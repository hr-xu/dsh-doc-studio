// @vitest-environment node
import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet, type WidgetType } from "@codemirror/view";
type Deco = Decoration;
import { buildLivePreview, livePreviewField, markdownLivePreview, setLivePreviewFrozenEffect } from "../src/extensions/md-live-preview.js";
import { commentsExtension, setCommentsEffect, setActiveCommentEffect } from "../src/extensions/comments.js";
import { buildMathDecorations, mathPreview } from "../src/extensions/math-preview.js";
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
    const decos = decorationsOf(state);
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

  it("keeps heading hashes hidden during drag-selection and freezes unfolding while pointer is down", () => {
    const h2LineStart = lineStarts[9]!; // "## 一、实测结果"
    const textStart = h2LineStart + 3; // start of "一、实测结果"
    const textEnd = textStart + "一、实测结果".length;
    const isHiddenAt = (state: EditorState, pos: number) =>
      decorationsOf(state).some((d) => d.deco.spec.widget === undefined && d.from <= pos && d.to > pos);

    // 1. Caret on another line: "## " (hashes + space) is hidden, title text is visible
    const away = make(0);
    expect(isHiddenAt(away, h2LineStart)).toBe(true);
    expect(isHiddenAt(away, h2LineStart + 2)).toBe(true);
    expect(isHiddenAt(away, textStart)).toBe(false);

    // 2. While frozen (pointer drag in progress), moving selection onto the heading does not unfold "## "
    const frozen = away
      .update({ effects: setLivePreviewFrozenEffect.of(true) }).state
      .update({ selection: { anchor: textStart } }).state;
    expect(isHiddenAt(frozen, h2LineStart)).toBe(true);

    // 3. Releasing mouse with a range selection over the heading text keeps "## " hidden
    const selected = frozen
      .update({ selection: { anchor: textStart, head: textEnd }, effects: setLivePreviewFrozenEffect.of(false) }).state;
    expect(isHiddenAt(selected, h2LineStart)).toBe(true);
    expect(isHiddenAt(selected, h2LineStart + 2)).toBe(true);

    // 4. Releasing mouse with a collapsed caret on the heading line unfolds "## " for editing
    const caret = frozen
      .update({ selection: { anchor: textStart }, effects: setLivePreviewFrozenEffect.of(false) }).state;
    expect(isHiddenAt(caret, h2LineStart)).toBe(false);

    // 5. Heading lines receive level-specific line classes and margin level badges
    const h1LineDeco = decorationsOf(away).find((d) => d.from === 0 && d.to === 0 && d.deco.spec.attributes?.class === "ds-cm-h1");
    const h2LineDeco = decorationsOf(away).find((d) => d.from === h2LineStart && d.to === h2LineStart && d.deco.spec.attributes?.class === "ds-cm-h2");
    expect(h1LineDeco?.deco.spec.attributes?.["data-heading-level"]).toBe("H1");
    expect(h2LineDeco?.deco.spec.attributes?.["data-heading-level"]).toBe("H2");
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
    // the mounted state carries exactly those two math replacements plus the mermaid block
    const mathDecos = decos.filter((d) => (d.deco.spec.widget as { constructor?: { name: string } })?.constructor?.name === "MathWidget");
    expect(mathDecos.map((d) => d.from)).toEqual([5, 54]);
    expect(decos).toHaveLength(3);
  });
});

describe("rail overlay decision uses the OUTER body width", () => {
  it("is a pure function of the body width (no dependence on the rail state → no oscillation)", () => {
    expect(isRailOverlay(0)).toBe(false);
    expect(isRailOverlay(600)).toBe(true);
    expect(isRailOverlay(719)).toBe(true);
    expect(isRailOverlay(720)).toBe(false);
    expect(isRailOverlay(780)).toBe(false);
    // 780 with a docked rail and a 560px text column: still "docked" (the inner width is irrelevant)
    expect(isRailOverlay(780)).toBe(false);
  });
});
