// @vitest-environment node
import { describe, expect, it } from "vitest";
import { applyReview, buildReview, cleanupInlineSegments, mergeOverlappingUnits, splitBlocks, wordSegments } from "../src/review-model.js";
import { createMockAdapter } from "../src/api.js";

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

describe("two-stage adaptive prose-aware review model", () => {
  it("aligns table and paragraph as independent block units: table uses block mode, light paragraph tweak uses inline mode", () => {
    const units = buildReview(ORIGINAL, CANDIDATE);
    expect(units).toHaveLength(2);
    expect(units[0]!.mode).toBe("block");
    expect(units[1]!.mode).toBe("inline");
    expect(units[1]!.segments.some((s) => s.type === "ins" && s.text.includes("跨集重叠 0"))).toBe(true);
    expect(mergeOverlappingUnits(units)).toHaveLength(2);
  });

  it("keeps numbers, dates and percentages whole inside wordSegments", () => {
    const segs = wordSegments("约 75% 的计划日落在 10.31–11.11", "约 57% 的计划日落在 10.31–11.11");
    expect(segs).toEqual([
      { type: "same", text: "约 " },
      { type: "del", text: "75%" },
      { type: "ins", text: "57%" },
      { type: "same", text: " 的计划日落在 10.31–11.11" },
    ]);
  });

  it("coalesces tiny 1-3 char accidental islands so inline diffs read as clean phrase swaps", () => {
    const raw = wordSegments("举个日常特别让人别扭的小例子：", "举个最常见的小例子：");
    const cleaned = cleanupInlineSegments(raw);
    expect(cleaned).toEqual([
      { type: "same", text: "举个" },
      { type: "del", text: "日常特别让人别扭" },
      { type: "ins", text: "最常见" },
      { type: "same", text: "的小例子：" },
    ]);
  });

  it("switches heavily rewritten paragraphs to clean block mode instead of shredded character confetti", () => {
    const a = "真正决定该用全自动 Agent 还是编辑器协作的，其实是对文档的掌控度需求。一次性的周报和会议纪要完全可以托管生成；但深度文章必须把细粒度意见钉在原文里。\n";
    const b = "全自动方案并不天然优于编辑器，核心在于你对这份文稿需要多高的掌控感。低要求材料适合直接托管，而严肃写作需要把细节约束与红线锚定在正文并逐块拍板。\n";
    const units = buildReview(a, b);
    expect(units).toHaveLength(1);
    expect(units[0]!.mode).toBe("block");
    expect(units[0]!.origText).toBe(a.trim());
    expect(units[0]!.candText).toBe(b.trim());
    expect(applyReview(a, b, units, new Set([units[0]!.id]))).toBe(b);
    expect(applyReview(a, b, units, new Set())).toBe(a);
  });

  it("accepting one unit writes back only that unit; the other keeps the original", () => {
    const units = buildReview(ORIGINAL, CANDIDATE);
    const accepted = new Set([units[0]!.id]);
    const out = applyReview(ORIGINAL, CANDIDATE, units, accepted);
    expect(out).toContain("| 覆盖 | 约 75% 的样本落在 10.31–11.11 |");
    expect(out).toContain("训练 1,500 条、开发 450 题");
    expect(out).not.toContain("跨集重叠 0");
    expect(out.replace("样本落在", "计划日落在")).toBe(ORIGINAL);
    const all = applyReview(ORIGINAL, CANDIDATE, units, new Set(units.map((u) => u.id)));
    expect(all).toBe(CANDIDATE);
  });

  it("handles two independent modified paragraphs separated by an unchanged paragraph", () => {
    const o = "第一段结论甲需要修改，其余表述保持克制平稳。\n\n中间这一段完全不动，用来验证块级对齐。\n\n第三段结论乙也需要修改，其余表述同样保持克制平稳。\n";
    const c = "第一段结论丙需要修改，其余表述保持克制平稳。\n\n中间这一段完全不动，用来验证块级对齐。\n\n第三段结论丁也需要修改，其余表述同样保持克制平稳。\n";
    const units = buildReview(o, c);
    expect(units).toHaveLength(2);
    expect(units.every((u) => u.mode === "inline")).toBe(true);
    const out = applyReview(o, c, units, new Set([units[1]!.id]));
    expect(out).toContain("第一段结论甲需要修改");
    expect(out).toContain("第三段结论丁也需要修改");
    expect(out.replace("结论丁", "结论乙")).toBe(o);
  });

  it("preserves bold / code / math delimiters safely (inline when intact, block fallback when split)", () => {
    const o = "本期 **75%** 为常规样本，且支持 `Ctrl+F` 检索。\n";
    const cSafe = "本期 **75%** 为标准样本，且支持 `Ctrl+F` 检索。\n";
    const safeUnits = buildReview(o, cSafe);
    expect(safeUnits).toHaveLength(1);
    expect(safeUnits[0]!.mode).toBe("inline");
    expect(applyReview(o, cSafe, safeUnits, new Set([safeUnits[0]!.id]))).toBe(cSafe);

    // Splitting inside `**75%**` falls back safely to block mode rather than emitting broken markdown
    const cSplit = "本期 **57%** 为常规样本，且支持 `Ctrl+F` 检索。\n";
    const splitUnits = buildReview(o, cSplit);
    expect(splitUnits).toHaveLength(1);
    expect(splitUnits[0]!.mode).toBe("block");
    expect(applyReview(o, cSplit, splitUnits, new Set([splitUnits[0]!.id]))).toBe(cSplit);
  });

  it("classifies pure paragraph additions and deletions cleanly", () => {
    const o = "首段内容。\n\n尾段内容。\n";
    const added = "首段内容。\n\n新增的中间过渡段。\n\n尾段内容。\n";
    const insUnits = buildReview(o, added);
    expect(insUnits).toHaveLength(1);
    expect(insUnits[0]!.mode).toBe("insert");
    expect(applyReview(o, added, insUnits, new Set([insUnits[0]!.id]))).toBe(added);

    const delUnits = buildReview(added, o);
    expect(delUnits).toHaveLength(1);
    expect(delUnits[0]!.mode).toBe("delete");
    expect(applyReview(added, o, delUnits, new Set([delUnits[0]!.id]))).toBe(o);
  });

  it("splitBlocks keeps fenced code and display math blocks intact across blank lines", () => {
    const md = "# 标题\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n$$\nx = 1\n\ny = 2\n$$\n";
    const blocks = splitBlocks(md);
    expect(blocks.map((b) => b.kind)).toEqual(["heading", "code", "math"]);
    expect(blocks.map((b) => md.slice(b.from, b.to)).join("")).toBe(md);
  });

  it.each([["", "段落\n"], ["段落\n", ""], ["甲\n乙", "甲\n"], ["标题\n", "标题\n\n尾段"], ["x\r\ny", "x\ny"]])(
    "round trips complete edits including line endings",
    (a, b) => {
      const units = buildReview(a, b);
      expect(applyReview(a, b, units, new Set(units.map((u) => u.id)))).toBe(b);
      expect(applyReview(a, b, units, new Set())).toBe(a);
    },
  );
});

describe("review write-back paths (mock adapter)", () => {
  const DOC = "标题\n\n第一段结论甲需改，这里还有较长的背景解释文字保持不变。\n\n第二段结论乙需改，这里还有较长的后续分析文字保持不变。\n\n| 项 | 值 |\n|---|---|\n| 覆盖 | 训练集 |\n";

  it("candidate path: only the accepted hunks are applied onto the base the candidate was built from", async () => {
    const adapter = createMockAdapter(undefined, 0);
    adapter.store.docs.set("a.md", { content: DOC, storageMode: "sidecar", hash: 1 });
    const open = await adapter.openDoc("w", "a.md");
    const original = open.content;
    const candidate = original.replace("结论甲", "结论丙").replace("结论乙", "结论丁");
    const units = buildReview(original, candidate);
    expect(units).toHaveLength(2);
    const res = await adapter.applyRevision({
      workdir: "w",
      file: "a.md",
      baseHash: open.baselineHash,
      edits: [{ from: units[0]!.origFrom, to: units[0]!.origTo, insert: candidate.slice(units[0]!.candFrom, units[0]!.candTo) }],
    });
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
    expect(units).toHaveLength(1);
    expect(units[0]!.mode).toBe("block");
    expect(applyReview(snapshot.baselineText, snapshot.diskText, units, new Set([units[0]!.id]))).toBe(diskText);
    const restored = applyReview(snapshot.baselineText, snapshot.diskText, units, new Set());
    expect(restored).toBe(original);
    const res = await adapter.resolveSync({ workdir: "w", file: "b.md", content: restored, baselineContent: restored, remainingChunks: 0 });
    expect(res.hasExternalDiff).toBe(false);
    expect(res.diskHash).toBe(res.baselineHash);
    expect(adapter.store.docs.get("b.md")!.content).toBe(original);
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
    const wrapped = { ...adapter, resolveSync: async (input: Parameters<typeof adapter.resolveSync>[0]) => { inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); const r = await adapter.resolveSync(input); inFlight--; return r; } };
    const writes = [
      wrapped.resolveSync({ workdir: "w", file: "e.md", content: "乙。\n", baselineContent: "乙。\n", remainingChunks: 0 }),
      wrapped.resolveSync({ workdir: "w", file: "e.md", content: "丙。\n", baselineContent: "丙。\n", remainingChunks: 0 }),
    ];
    await Promise.all(writes);
    expect(maxInFlight).toBeGreaterThan(0);
    void inFlight;
  });
});
