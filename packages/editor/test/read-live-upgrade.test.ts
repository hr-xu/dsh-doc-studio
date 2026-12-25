// @vitest-environment node
import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet, type WidgetType } from "@codemirror/view";
type Deco = Decoration;
import { buildInlineLivePreview, buildLivePreview, livePreviewField, markdownLivePreview } from "../src/extensions/md-live-preview.js";
import { commentsExtension, setCommentsEffect, setActiveCommentEffect } from "../src/extensions/comments.js";
import { buildInlineMathDecorations, buildMathDecorations, mathPreview } from "../src/extensions/math-preview.js";
import { isRailOverlay } from "../src/components/DocStudioView.js";
import { resolveRenderedSelectionToSource, visibleMap, isTableSeparator } from "../src/markdown-source-map.js";

/** The user's document shape: code chips, bold, a multi-column GFM table. */
const DOC = `# 背景

两版实验均基于同一套 \`15\` 日序列快照（ODPS 表每个 \`ds\` 分区记录同一计划从 \`ds-14\` 至 \`ds\` 的连续记录）：

| 实验版本 | 取题方式 | 样本规模 | 现有局限 |
|---|---|---|---|
| **第一版**（动作预测） | 取第 15 天 \`t\` 日为决策点 | 训练 \`1,500\` 条 | 本地无 \`t+1\` 事后表现 |
| 昨日小范围验证 | 在 15 天序列中间滑动 | 留出 232 题 | 样本集中在双十一 |

## 一、实测结果

- 无泄漏、无串商家
`;

const lines = DOC.split("\n");
// line starts straight from CodeMirror's own text model (no hand-rolled offset math)
const lineStarts: number[] = [];
{
  const text = EditorState.create({ doc: DOC }).doc;
  for (let i = 1; i <= text.lines; i++) lineStarts.push(text.line(i).from);
}
const rawOf = (line: number, needle: string) => lineStarts[line]! + lines[line]!.indexOf(needle);
const slice = (r: { from: number; to: number } | null) => (r ? DOC.slice(r.from, r.to) : null);

describe("markdown source map (Read view ↔ source)", () => {
  it("maps a selection inside a bold cell with code chips back to the exact raw markdown", () => {
    // rendered text of the first body row's cell: "**第一版**（动作预测）" renders as "第一版（动作预测）"
    const r = resolveRenderedSelectionToSource(DOC, 4, 8, "第一版（动作预测）");
    expect(r).not.toBeNull();
    // the rendered text maps onto the raw markdown *including* the markers it was made of
    expect(slice(r)).toBe("第一版**（动作预测）");
    expect(r!.from).toBe(rawOf(6, "**第一版**") + 2);
    // a code chip inside another cell: rendered "训练 1,500 条" ← source "训练 `1,500` 条"
    const r2 = resolveRenderedSelectionToSource(DOC, 4, 8, "训练 1,500 条");
    expect(slice(r2)).toBe("训练 `1,500` 条");
  });

  it("maps selections with many code chips and soft line breaks", () => {
    const r = resolveRenderedSelectionToSource(DOC, 2, 3, "同一套 15 日序列快照（ODPS 表每个 ds 分区");
    expect(slice(r)).toBe("同一套 `15` 日序列快照（ODPS 表每个 `ds` 分区");
    const r2 = resolveRenderedSelectionToSource(DOC, 2, 3, "从 ds-14 至 ds 的连续记录");
    expect(slice(r2)).toBe("从 `ds-14` 至 `ds` 的连续记录");
  });

  it("falls back gracefully when nothing matches and exposes the visible map", () => {
    expect(resolveRenderedSelectionToSource(DOC, 0, 10, "这段文字不存在于任何地方")).toBeNull();
    expect(resolveRenderedSelectionToSource(DOC, undefined, undefined, "无泄漏、无串商家")).not.toBeNull();
    expect(visibleMap(DOC, 5, 6)).toEqual([]); // separator row has no visible text
    expect(isTableSeparator("|---|---|")).toBe(true);
    expect(isTableSeparator("| 实验版本 | 取题方式 |")).toBe(false);
  });
});

const flatten = (x: unknown): DecorationSet[] => {
  if (Array.isArray(x)) return x.flatMap(flatten);
  return x && typeof (x as DecorationSet).between === "function" ? [x as DecorationSet] : [];
};
function decorationsOf(state: EditorState): Array<{ from: number; to: number; deco: Deco }> {
  // the facet lists the combined set plus per-field sets: de-duplicate identical entries
  const out = new Map<string, { from: number; to: number; deco: Deco }>();
  for (const set of flatten(state.facet(EditorView.decorations))) {
    set.between(0, state.doc.length, (from, to, deco) => void out.set(`${from}:${to}:${deco.startSide}:${deco.endSide}:${String(deco.spec.block)}`, { from, to, deco }));
  }
  return [...out.values()].sort((a, b) => a.from - b.from);
}

describe("Live mode: tables render as a block widget from a StateField; marks unfold token by token", () => {
  const make = (anchor: number, head = anchor) => EditorState.create({ doc: DOC, extensions: [markdownLivePreview()], selection: { anchor, head } });

  it("renders a GFM table as a TableWidget block while the cursor is outside it", () => {
    const state = make(0);
    const inField: Array<{ from: number; to: number; deco: Deco }> = [];
    state.field(livePreviewField).between(0, state.doc.length, (from, to, deco) => void inField.push({ from, to, deco }));
    const table = inField.find((d) => (d.deco.spec.widget as { constructor?: { name: string } } | undefined)?.constructor?.name === "TableWidget");
    expect(table).toBeDefined();
    expect(table!.deco.spec.block).toBe(true);
    expect(table!.from).toBe(lineStarts[4]);
    expect(table!.to).toBe(lineStarts[8] - 1); // header + separator + 2 body rows (last line without its newline)
    // it must be a RANGE replacement (a point Decoration.widget may not have a non-empty range)
    expect(table!.deco.eq(Decoration.replace({ widget: table!.deco.spec.widget as WidgetType, block: true }))).toBe(true);
    expect(state.facet(EditorView.decorations)).toBeDefined();
  });

  it("keeps a comment on the selected occurrence in a rendered table", () => {
    const doc = "# 数据\n\n| 类型 | 比例 |\n| --- | --- |\n| A | 75% |\n| B | 75% |";
    const entry = { id: "second", from: doc.lastIndexOf("75%"), to: doc.lastIndexOf("75%") + 3, status: "open" as const };
    const state = EditorState.create({ doc, extensions: [markdownLivePreview(), commentsExtension()] })
      .update({ effects: [setCommentsEffect.of([entry]), setActiveCommentEffect.of(entry.id)] }).state;
    const table = decorationsOf(state).find(item => item.deco.spec.widget?.constructor.name === "TableWidget");
    expect(table?.deco.spec.widget).toMatchObject({ marks: [entry], activeId: entry.id });
  });

  it("expands the table to source as soon as the cursor is inside it", () => {
    const state = make(rawOf(7, "昨日"));
    const widgets = decorationsOf(state).filter((d) => (d.deco.spec.widget as { constructor?: { name: string } } | undefined)?.constructor?.name === "TableWidget");
    expect(widgets).toHaveLength(0);
  });

  it("only unfolds the ONE code span the cursor touches; the other two on the line stay rendered", () => {
    const line = 2;
    // three code chips on line 2: `15`, `ds`, `ds-14` — put the cursor inside the first
    const firstFrom = rawOf(line, "`15`");
    const state = make(firstFrom + 1, firstFrom + 4);
    const decos: Array<{ from: number; to: number; deco: Deco }> = [];
    buildLivePreview(state).between(0, state.doc.length, (from, to, deco) => void decos.push({ from, to, deco }));
    // live-preview "hiding" = a replace decoration (no widget) strictly covering the position
    const hidden = (pos: number) => decos.some((d) => d.deco.spec.widget === undefined && d.from <= pos && d.to > pos);
    const chip = (text: string) => {
      const at = rawOf(line, `\`${text}\``);
      return { open: at, close: at + text.length + 1 };
    };
    const c1 = chip("15");
    const c2 = chip("ds");
    const c3 = chip("ds-14");
    expect(hidden(c1.open)).toBe(false); // touched: its backticks are shown
    expect(hidden(c1.close)).toBe(false);
    expect(hidden(c2.open)).toBe(true); // untouched: still rendered as a chip
    expect(hidden(c2.close)).toBe(true);
    expect(hidden(c3.open)).toBe(true);
    expect(hidden(c3.close)).toBe(true);
    // heading '#' and its trailing space on another line stay hidden together
    expect(hidden(0)).toBe(true);
    expect(hidden(1)).toBe(true);
  });

  it("keeps heading hashes calm on clicks and left-edge drag-selections, unfolding only when editing the prefix or an empty heading", () => {
    const h2LineStart = lineStarts[9]!; // "## 一、实测结果"
    const textStart = h2LineStart + 3; // start of "一、实测结果"
    const textEnd = textStart + "一、实测结果".length;
    const allLiveDecos = (state: EditorState) => {
      const out: Array<{ from: number; to: number; deco: Deco }> = [];
      buildLivePreview(state).between(0, state.doc.length, (from, to, deco) => void out.push({ from, to, deco }));
      return out;
    };
    const isHiddenAt = (state: EditorState, pos: number) =>
      allLiveDecos(state).some((d) => d.deco.spec.widget === undefined && d.from <= pos && d.to > pos);

    // 1. Caret on another line: "## " (hashes + space) is hidden, title text is visible
    const away = make(0);
    expect(isHiddenAt(away, h2LineStart)).toBe(true);
    expect(isHiddenAt(away, h2LineStart + 2)).toBe(true);
    expect(isHiddenAt(away, textStart)).toBe(false);

    // 2. Clicking at the left edge of the heading text does NOT jump-unfold "## "
    const clickedLeft = make(textStart);
    expect(isHiddenAt(clickedLeft, h2LineStart)).toBe(true);
    expect(isHiddenAt(clickedLeft, h2LineStart + 2)).toBe(true);

    // 3. Drag-selecting from line.from (left of first char) across heading text keeps "## " hidden
    const draggedFromEdge = make(h2LineStart, textEnd);
    expect(isHiddenAt(draggedFromEdge, h2LineStart)).toBe(true);
    const draggedText = make(textStart, textEnd);
    expect(isHiddenAt(draggedText, h2LineStart)).toBe(true);

    // 4. Moving caret strictly inside the "##" prefix or typing an empty "## " heading unfolds it
    const insidePrefix = make(h2LineStart + 1);
    expect(isHiddenAt(insidePrefix, h2LineStart)).toBe(false);
    const emptyHeading = EditorState.create({ doc: "## ", extensions: [markdownLivePreview()], selection: { anchor: 3 } });
    expect(isHiddenAt(emptyHeading, 0)).toBe(false);

    // 5. Heading lines receive level-specific line classes and margin level badges
    const decos = allLiveDecos(away);
    const h1LineDeco = decos.find((d) => d.from === 0 && d.to === 0 && d.deco.spec.attributes?.class === "ds-cm-h1");
    const h2LineDeco = decos.find((d) => d.from === h2LineStart && d.to === h2LineStart && d.deco.spec.attributes?.class === "ds-cm-h2");
    expect(h1LineDeco?.deco.spec.attributes?.["data-heading-level"]).toBe("H1");
    expect(h2LineDeco?.deco.spec.attributes?.["data-heading-level"]).toBe("H2");
  });

  it("scopes inline live-preview and inline math builds strictly to the visible viewport ranges", () => {
    const state = make(0);
    // Only ask for line 9 ("## 一、实测结果"): line 0 ("# 背景") and line 2 (`15`) must NOT be built
    const h2LineStart = lineStarts[9]!;
    const h2LineEnd = h2LineStart + lines[9]!.length;
    const viewportOnly = buildInlineLivePreview(state, [{ from: h2LineStart, to: h2LineEnd }]);
    const built: Array<{ from: number; to: number }> = [];
    viewportOnly.between(0, state.doc.length, (from, to) => void built.push({ from, to }));
    expect(built.length).toBeGreaterThan(0);
    expect(built.every((d) => d.from >= h2LineStart && d.to <= h2LineEnd)).toBe(true);

    const mathDoc = EditorState.create({ doc: "top $a$\n\nmid text\n\nbottom $b$\n", extensions: [mathPreview({ kind: "md" })], selection: { anchor: 10 } });
    const topEnd = "top $a$".length;
    const inlineViewport = buildInlineMathDecorations(mathDoc, "md", [{ from: 0, to: topEnd }]);
    expect(inlineViewport.size).toBe(1);
  });

  it("renders nested lists with hanging-indent depth, geometric bullets, ordered marks, task boxes, blockquotes, and hr", () => {
    const doc = [
      "1. **Motivation:**",
      "  - child bullet",
      "    - grandchild bullet",
      "2. **Benchmark:**",
      "  - [x] completed task",
      "> calm quote",
      "",
      "---",
      "",
    ].join("\n");
    const state = EditorState.create({ doc, extensions: [markdownLivePreview()], selection: { anchor: doc.length } });
    const decos: Array<{ from: number; to: number; deco: Deco }> = [];
    buildLivePreview(state).between(0, doc.length, (from, to, deco) => void decos.push({ from, to, deco }));

    const lineStyleAt = (lineNo: number) => {
      const start = state.doc.line(lineNo).from;
      return decos.find((d) => d.from === start && d.to === start && d.deco.spec.attributes?.class?.includes("ds-cm-li"));
    };
    const widgetAt = (lineNo: number) => {
      const line = state.doc.line(lineNo);
      return decos.find((d) => d.from >= line.from && d.to <= line.to && d.deco.spec.widget)?.deco.spec.widget as
        | { constructor?: { name: string }; depth?: number; label?: string; checked?: boolean }
        | undefined;
    };

    // Line 1: top-level ordered list (depth 0)
    expect(lineStyleAt(1)?.deco.spec.attributes?.style).toContain("--ds-li-depth: 0");
    expect(widgetAt(1)?.constructor?.name).toBe("OrderedMarkWidget");
    expect(widgetAt(1)?.label).toBe("1.");

    // Line 2: 2-space child bullet under `1.` → depth 1, hollow ring bullet
    expect(lineStyleAt(2)?.deco.spec.attributes?.style).toContain("--ds-li-depth: 1");
    expect(widgetAt(2)?.constructor?.name).toBe("BulletWidget");
    expect(widgetAt(2)?.depth).toBe(1);

    // Line 3: 4-space grandchild bullet → depth 2, square bullet
    expect(lineStyleAt(3)?.deco.spec.attributes?.style).toContain("--ds-li-depth: 2");
    expect(widgetAt(3)?.constructor?.name).toBe("BulletWidget");
    expect(widgetAt(3)?.depth).toBe(2);

    // Line 4: second top-level ordered item gets top breathing room class
    expect(lineStyleAt(4)?.deco.spec.attributes?.class).toContain("ds-cm-li-top");
    expect(widgetAt(4)?.label).toBe("2.");

    // Line 5: GFM task checkbox
    expect(widgetAt(5)?.constructor?.name).toBe("TaskCheckboxWidget");
    expect(widgetAt(5)?.checked).toBe(true);

    // Line 6: blockquote line class + hidden `> `
    const qStart = state.doc.line(6).from;
    expect(decos.some((d) => d.from === qStart && d.to === qStart && d.deco.spec.attributes?.class === "ds-cm-blockquote")).toBe(true);
    expect(decos.some((d) => d.from === qStart && d.to === qStart + 2 && d.deco.spec.widget === undefined)).toBe(true);

    // Line 8: horizontal rule widget
    expect(widgetAt(8)?.constructor?.name).toBe("HorizontalRuleWidget");
  });

  it("unfold state is a pure function of the state (no ViewPlugin provides block widgets)", () => {
    expect(typeof buildLivePreview).toBe("function");
    const a = buildLivePreview(make(0));
    const b = buildLivePreview(make(0));
    expect(a.size).toBe(b.size);
    void livePreviewField;
  });

  it("mermaid fences and display math are block REPLACEMENTS from a StateField", () => {
    const doc = "para $x$ here\n\n```mermaid\nflowchart LR\n  A --> B\n```\n\n$$\na + b\n$$\n";
    // markdownLivePreview() already mounts mathPreview({ kind: "md" }) — mount it exactly once
    const state = EditorState.create({ doc, extensions: [markdownLivePreview()], selection: { anchor: 0 } });
    const decos = decorationsOf(state);
    const blocks = decos.filter((d) => d.deco.spec.block);
    expect(blocks).toHaveLength(2); // mermaid + display math
    for (const b of blocks) {
      expect(b.to).toBeGreaterThan(b.from);
      expect(b.deco.eq(Decoration.replace({ widget: b.deco.spec.widget as WidgetType, block: true }))).toBe(true);
    }
    expect(blocks.map((b) => (b.deco.spec.widget as { tex?: string }).tex)).toContain("\na + b\n");
    const math = EditorState.create({ doc: "para $x$ here\n\n$$\na + b\n$$\n", extensions: [mathPreview({ kind: "md" })], selection: { anchor: 0 } });
    expect(buildMathDecorations(math, "md").size).toBe(2);
    // Block StateFields carry only the 2 block replacements (mermaid + display math); inline $x$ is viewport-scoped in ViewPlugin.
    expect(decos).toHaveLength(2);
    expect(buildInlineMathDecorations(math, "md", [{ from: 0, to: math.doc.length }]).size).toBe(1);
  });
});

describe("rail overlay decision uses the OUTER body width", () => {
  it("is a pure function of the body width & pin flag (no dependence on inner width → no oscillation)", () => {
    expect(isRailOverlay(0)).toBe(false);
    expect(isRailOverlay(600)).toBe(true);
    expect(isRailOverlay(960, true)).toBe(true);
    expect(isRailOverlay(1039, true)).toBe(true);
    expect(isRailOverlay(1040, false)).toBe(true);
    expect(isRailOverlay(1040, true)).toBe(false);
    // 1100 pinned with a docked rail: still "docked" (the inner editor width is irrelevant)
    expect(isRailOverlay(1100, true)).toBe(false);
  });
});

describe("CM6 heightMap & hanging-indent CSS invariants", () => {
  it("keeps vertical margins at 0 on CM6 block widgets and resets text-indent on inline-block descendants inside lists", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const css = fs.readFileSync(path.resolve(import.meta.dirname, "../src/styles/typography.css"), "utf8");
    // Block widgets directly inside `.cm-content` must have margin: 0 so CM6 heightMap never drifts downward
    expect(css).toMatch(/\.ds-studio\s+\.cm-content\s*>\s*\.ds-math-display\s*\{[^}]*margin:\s*0;/);
    expect(css).toMatch(/\.ds-studio\s+\.cm-content\s*>\s*\.ds-mermaid\s*\{[^}]*margin:\s*0;/);
    expect(css).toMatch(/\.ds-live-table-wrap\s*\{[^}]*margin:\s*0;/);
    expect(css).toMatch(/\.ds-image-wrap\s*\{[^}]*margin:\s*0;/);
    // Negative hanging text-indent on `.cm-line.ds-cm-li` must not cascade into inline KaTeX / widgets
    expect(css).toMatch(/\.ds-studio\s+\.cm-editor\s+\.cm-line\.ds-cm-li\s+\*\s*\{[^}]*text-indent:\s*0;/);
    expect(css).toMatch(/\.ds-math-inline\s*\{[^}]*text-indent:\s*0;/);
  });

  it("decorates H1 through H6 heading lines", () => {
    const doc = "# H1\n## H2\n### H3\n#### H4\n##### H5\n###### H6\nbody\n";
    const state = EditorState.create({ doc, extensions: [markdownLivePreview()], selection: { anchor: doc.length } });
    const set = buildInlineLivePreview(state, [{ from: 0, to: state.doc.length }]);
    const decos: Array<{ from: number; to: number; deco: Decoration }> = [];
    set.between(0, state.doc.length, (from, to, deco) => { decos.push({ from, to, deco }); });
    for (let lvl = 1; lvl <= 6; lvl++) {
      const line = state.doc.line(lvl);
      expect(decos.some((d) => d.from === line.from && d.to === line.from && d.deco.spec.attributes?.class === `ds-cm-h${lvl}`)).toBe(true);
    }
  });

  it("renders inline math below a mermaid/code fence even when visibleRanges starts at the closing fence", () => {
    const doc = "```mermaid\nflowchart LR\n  A --> B\n```\n\n- item with $\\mathcal{L} = \\{e_i\\}$ after fence\n";
    const state = EditorState.create({ doc, extensions: [markdownLivePreview()], selection: { anchor: 0 } });
    // Simulate CM6 visibleRanges starting right at the closing ``` line after a block widget
    const closingFenceLine = state.doc.line(4);
    const decos = buildInlineMathDecorations(state, "md", [{ from: closingFenceLine.from, to: doc.length }]);
    expect(decos.size).toBe(1);
  });
});
