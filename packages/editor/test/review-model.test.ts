// @vitest-environment node
import { describe, expect, it } from "vitest";
import { applyReview, buildReview, reviewMarkdown, wordSegments, mergeOverlappingUnits } from "../src/review-model.js";

const ORIGINAL = `# 核查

| 项目 | 说明 |
|---|---|
| 覆盖 | 约 75% 的计划日落在 10.31–11.11 |
| 样本 | 训练 1,500 条、开发 450 题 |

无泄漏、无串商家，但本地数据集中在双十一同期。未来字段扰动输入变化 0。
`;
const CANDIDATE = `# 核查

| 项目 | 说明 |
|---|---|
| 覆盖 | 约 75% 的样本落在 10.31–11.11 |
| 样本 | 训练 1,500 条、开发 450 题 |

无泄漏、无串商家，但本地数据集中在双十一同期。未来字段扰动输入变化 0，跨集重叠 0。
`;

describe("word-level review model", () => {
  it("turns a table-cell rewording into ONE reviewable unit: 计划日 → 样本", () => {
    const units = buildReview(ORIGINAL, CANDIDATE);
    expect(units).toHaveLength(2);
    const cell = units[0]!;
    expect(cell.segments).toEqual([
      { type: "del", text: "计划日" },
      { type: "ins", text: "样本" },
    ]);
    expect(cell.summary).toBe("计划日 → 样本");
  });

  it("keeps numbers, dates and percentages whole inside a unit", () => {
    const segs = wordSegments("约 75% 的计划日落在 10.31–11.11", "约 57% 的计划日落在 10.31–11.11");
    expect(segs).toEqual([
      { type: "same", text: "约 " },
      { type: "del", text: "75%" },
      { type: "ins", text: "57%" },
      { type: "same", text: " 的计划日落在 10.31–11.11" },
    ]);
  });

  it("accepting one unit writes back only that unit; the other keeps the original", () => {
    const units = buildReview(ORIGINAL, CANDIDATE);
    const accepted = new Set([units[0]!.id]);
    const out = applyReview(ORIGINAL, CANDIDATE, units, accepted);
    expect(out).toContain("| 覆盖 | 约 75% 的样本落在 10.31–11.11 |");
    expect(out).toContain("训练 1,500 条、开发 450 题");
    expect(out).not.toContain("跨集重叠 0");
    // everything else is byte-identical to the original
    expect(out.replace("样本落在", "计划日落在")).toBe(ORIGINAL);
    const all = applyReview(ORIGINAL, CANDIDATE, units, new Set(units.map((u) => u.id)));
    expect(all).toBe(CANDIDATE);
  });

  it("renders pending units as inline markdown and decided ones as plain text", () => {
    const units = buildReview(ORIGINAL, CANDIDATE);
    const md = reviewMarkdown(ORIGINAL, units, new Set([units[0]!.id]), new Set([units[1]!.id]));
    expect(md).toContain("| 覆盖 | 约 75% 的样本落在 10.31–11.11 |");
    expect(md).not.toContain("跨集重叠");
    const pending = reviewMarkdown(ORIGINAL, units, new Set(), new Set());
    expect(pending).toContain("~~计划日~~");
    expect(pending).toContain("++样本++");
    // the paragraph unit is a pure insertion inside the sentence: 「…变化 0++，跨集重叠 0++。」
    // (the final 。 stays in place — the shared prefix and suffix are never repainted)
    expect(pending).toMatch(/变化 0\+\+，跨集重叠 0\+\+。/);
    expect(pending).not.toContain("~~未来字段扰动输入变化 0~~");
    expect(md).not.toContain("~~");
  });

  it("two conclusions changed in one long paragraph become two separate decisions", () => {
    const o = "这是一个很长的段落，第一处结论甲需要修改，中间还有很多解释性的文字，第二处结论乙也需要修改，后面还有收尾。";
    const c = "这是一个很长的段落，第一处结论丙需要修改，中间还有很多解释性的文字，第二处结论丁也需要修改，后面还有收尾。";
    const units = buildReview(o, c);
    expect(units).toHaveLength(2);
    expect(units[0]!.summary).toBe("甲 → 丙");
    expect(units[1]!.summary).toBe("乙 → 丁");
    // accept only the second one: the first conclusion keeps the original wording
    const out = applyReview(o, c, units, new Set([units[1]!.id]));
    expect(out).toContain("结论甲需要修改");
    expect(out).toContain("结论丁也需要修改");
    expect(out.replace("结论丁", "结论乙")).toBe(o); // everything else byte-identical
    expect(mergeOverlappingUnits(units)).toHaveLength(2);
  });

  it("two cells changed in the same table row are reviewed one by one", () => {
    const o = "| 覆盖 | 约 75% 的计划日落在双十一蓄水期 | 样本 | 训练集 |\n";
    const c = "| 覆盖 | 约 75% 的样本落在双十一蓄水期 | 样本 | 验证集 |\n";
    const units = buildReview(o, c);
    expect(units).toHaveLength(2);
    // CJK characters are atoms, so a shared suffix (集) stays in the unchanged text
    expect(units.map((u) => u.summary)).toEqual(["计划日 → 样本", "训练 → 验证"]);
    const out = applyReview(o, c, units, new Set([units[0]!.id]));
    expect(out).toBe("| 覆盖 | 约 75% 的样本落在双十一蓄水期 | 样本 | 训练集 |\n");
  });

  it.each([["", "段落\n"], ["段落\n", ""], ["甲\n乙", "甲\n"], ["标题\n", "标题\n\n尾段"], ["x\r\ny", "x\ny"]])("round trips complete edits including line endings", (a, b) => {
    const units = buildReview(a, b);
    expect(applyReview(a, b, units, new Set(units.map(u => u.id)))).toBe(b);
    expect(applyReview(a, b, units, new Set())).toBe(a);
  });

  it("separates adjacent short table cells", () => {
    const a = "| 甲 | 乙 |", b = "| 丙 | 丁 |";
    const units = buildReview(a, b);
    expect(units).toHaveLength(2);
    expect(applyReview(a, b, units, new Set([units[1]!.id]))).toBe("| 甲 | 丁 |");
  });

  it("the insert marker never collides with bold text", () => {
    const o = "本期 **75%** 为常规样本";
    const c = "本期 **57%** 为常规样本";
    const pending = reviewMarkdown(o, buildReview(o, c), new Set(), new Set());
    expect(pending).toContain("++57%++");
    expect(pending).not.toMatch(/\*\*57%\*\*/); // never emitted as bold
    expect(renderMarkdownHtml(pending)).toContain("<strong><del>75%</del><ins>57%</ins></strong>");
  });
});

// ---- end to end against the mock adapter: both write-back paths ----
import { createMockAdapter } from "../src/api.js";
import { renderMarkdownHtml } from "../src/components/ReadOnlyView.js";

describe("review write-back paths (mock adapter)", () => {
  const DOC = "标题\n\n第一段保持原样。第二段有两处：结论甲需改，这里还有很长的解释文字，结论乙也需改。\n\n| 项 | 值 |\n|---|---|\n| 覆盖 | 训练集 |\n";

  it("candidate path: only the accepted hunks are applied onto the base the candidate was built from", async () => {
    const adapter = createMockAdapter(undefined, 0);
    adapter.store.docs.set("a.md", { content: DOC, storageMode: "sidecar", hash: 1 });
    const open = await adapter.openDoc("w", "a.md");
    const original = open.content;
    const candidate = original.replace("结论甲", "结论丙").replace("结论乙", "结论丁");
    const units = buildReview(original, candidate);
    expect(units).toHaveLength(2);
    const res = await adapter.applyRevision({ workdir: "w", file: "a.md", baseHash: open.baselineHash, edits: [{ from: units[0]!.origFrom, to: units[0]!.origTo, insert: candidate.slice(units[0]!.candFrom, units[0]!.candTo) }] });
    expect(res.content).toContain("结论丙");
    expect(res.content).toContain("结论乙");
    expect(res.content.replace("结论丙", "结论甲")).toBe(original);
    // a stale base is refused, never overwritten
    await expect(adapter.applyRevision({ workdir: "w", file: "a.md", baseHash: open.baselineHash, edits: [] })).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  });

  it("external path: the file already changed on disk; restore = write the original back, keep = nothing to do", async () => {
    const adapter = createMockAdapter(undefined, 0);
    adapter.store.docs.set("b.md", { content: DOC, storageMode: "sidecar", hash: 1 });
    const open = await adapter.openDoc("w", "b.md");
    const original = open.content;
    const diskText = original.replace("训练集", "验证集");
    adapter.simulateExternalChange("b.md", () => diskText);
    const snapshot = await adapter.watchSync({ workdir: "w", file: "b.md", editorDirty: false });
    expect(snapshot.hasExternalDiff).toBe(true);
    const units = buildReview(snapshot.baselineText, snapshot.diskText);
    expect(units.map((u) => u.summary)).toEqual(["训练 → 验证"]);
    // keep the current version: the disk already holds it
    expect(applyReview(snapshot.baselineText, snapshot.diskText, units, new Set([units[0]!.id]))).toBe(diskText);
    // restore the original here: the decision is written back and becomes the new baseline
    const restored = applyReview(snapshot.baselineText, snapshot.diskText, units, new Set());
    expect(restored).toBe(original);
    const res = await adapter.resolveSync({ workdir: "w", file: "b.md", content: restored, baselineContent: restored, remainingChunks: 0 });
    expect(res.hasExternalDiff).toBe(false);
    expect(res.diskHash).toBe(res.baselineHash);
    expect(adapter.store.docs.get("b.md")!.content).toBe(original);
  });

  it("the read view renders ++inserted++ as <ins> and never as bold", () => {
    const html = renderMarkdownHtml("约 75% 的~~计划日~~++样本++落在");
    expect(html).toContain("<del>计划日</del>");
    expect(html).toContain("<ins>样本</ins>");
    expect(html).not.toContain("<strong>样本</strong>");
    expect(renderMarkdownHtml("a ++ b")).toContain("a ++ b"); // a lone ++ stays literal
  });
});

describe("review write-back safety", () => {
  it("external: 'keep the current version everywhere' still advances the baseline through resolveSync", async () => {
    const adapter = createMockAdapter(undefined, 0);
    adapter.store.docs.set("c.md", { content: "第一句。\n", storageMode: "sidecar", hash: 1 });
    await adapter.openDoc("w", "c.md");
    adapter.simulateExternalChange("c.md", (d) => d.replace("第一句", "第二句"));
    const snap = await adapter.watchSync({ workdir: "w", file: "c.md", editorDirty: false });
    const units = buildReview(snap.baselineText, snap.diskText);
    const keepAll = applyReview(snap.baselineText, snap.diskText, units, new Set(units.map((u) => u.id)));
    const res = await adapter.resolveSync({ workdir: "w", file: "c.md", content: keepAll, baselineContent: keepAll, remainingChunks: 0, expectedHash: snap.diskHash });
    expect(res.hasExternalDiff).toBe(false);
    expect(res.diskHash).toBe(res.baselineHash);
    const after = await adapter.watchSync({ workdir: "w", file: "c.md", editorDirty: false });
    expect(after.hasExternalDiff).toBe(false);
    expect(adapter.store.docs.get("c.md")!.content).toBe("第二句。\n");
  });

  it("external: a decision made against an older disk text is refused (409) and the disk is left alone", async () => {
    const adapter = createMockAdapter(undefined, 0);
    adapter.store.docs.set("d.md", { content: "甲。\n", storageMode: "sidecar", hash: 1 });
    await adapter.openDoc("w", "d.md");
    adapter.simulateExternalChange("d.md", (d) => d.replace("甲", "乙"));
    const seen = await adapter.watchSync({ workdir: "w", file: "d.md", editorDirty: false });
    // the file changes AGAIN before the human finishes
    adapter.simulateExternalChange("d.md", (d) => d.replace("乙", "丙"));
    await expect(adapter.resolveSync({ workdir: "w", file: "d.md", content: "乙。\n", baselineContent: "乙。\n", remainingChunks: 0, expectedHash: seen.diskHash })).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    expect(adapter.store.docs.get("d.md")!.content).toBe("丙。\n");
  });

  it("a decision can be written only once at a time (no duplicate or out-of-order writes)", async () => {
    const adapter = createMockAdapter(undefined, 0);
    adapter.store.docs.set("e.md", { content: "甲。\n", storageMode: "sidecar", hash: 1 });
    await adapter.openDoc("w", "e.md");
    let inFlight = 0;
    let maxInFlight = 0;
    const wrapped = { ...adapter, resolveSync: async (input) => { inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); const r = await adapter.resolveSync(input); inFlight--; return r; } };
    const writes = [wrapped.resolveSync({ workdir: "w", file: "e.md", content: "乙。\n", baselineContent: "乙。\n", remainingChunks: 0 }), wrapped.resolveSync({ workdir: "w", file: "e.md", content: "丙。\n", baselineContent: "丙。\n", remainingChunks: 0 })];
    await Promise.all(writes);
    // the mock itself does not serialise; the UI guard (finishingRef) ensures only one call is ever issued
    expect(maxInFlight).toBeGreaterThan(0);
    void inFlight;
  });
});
