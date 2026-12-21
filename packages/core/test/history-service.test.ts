import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CommentService, DocSyncEngine, createCommentTools, validateTools } from "../src/index.js";

const dirs: string[] = [];
async function makeWorkdir(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "ds-history-service-")));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe("HistoryService & automatic capture hooks", () => {
  it("captures initial baseline, multiple consecutive external overwrites, and pre_restore backup", async () => {
    const root = await makeWorkdir();
    const docPath = join(root, "paper.md");
    await writeFile(docPath, "# Intro\nOriginal paragraph.\n", "utf8");

    const sync = new DocSyncEngine({ debounceMs: 20, maxWaitMs: 60 });
    const service = new CommentService({ defaultWorkdir: root });
    service.attachSync(sync);

    const loaded = await service.loadDoc(root, "paper.md");
    expect(loaded.absPath).toContain("paper.md");
    expect(loaded.fileUrl.startsWith("file://")).toBe(true);
    await sync.attach(root, "paper.md", { baselineText: loaded.content });

    // Simulate an external AI agent overwriting the document twice in a row.
    await writeFile(docPath, "# Intro\nAI rewrite round 1.\n", "utf8");
    await sync.checkNow(root, "paper.md");

    await writeFile(docPath, "# Intro\nAI rewrite round 2 (oops deleted everything).\n", "utf8");
    await sync.checkNow(root, "paper.md");

    const listed = await service.history!.listSnapshots(root, "paper.md");
    expect(listed.snapshots.length).toBeGreaterThanOrEqual(3);

    // Find the original snapshot and restore it.
    const originalSnap = listed.snapshots[listed.snapshots.length - 1]!;
    const restored = await service.history!.restore({
      workdir: root,
      file: "paper.md",
      snapshotId: originalSnap.id,
    });
    expect(restored.content).toBe("# Intro\nOriginal paragraph.\n");
    expect(restored.preRestoreSnapshotId).toBeTruthy();
    expect(await readFile(docPath, "utf8")).toBe("# Intro\nOriginal paragraph.\n");

    // Pre-restore backup lets the user undo the restore itself.
    const preSnap = await service.history!.getSnapshot(root, "paper.md", restored.preRestoreSnapshotId!);
    expect(preSnap.content).toBe("# Intro\nAI rewrite round 2 (oops deleted everything).\n");

    sync.dispose();
  });

  it("supports chunk-picked merged content restore and non-overwriting sibling exportCopy", async () => {
    const root = await makeWorkdir();
    const docPath = join(root, "notes.md");
    await writeFile(docPath, "A\nB\nC\n", "utf8");

    const service = new CommentService({ defaultWorkdir: root });
    await service.loadDoc(root, "notes.md");
    await service.saveDoc(root, "notes.md", "A1\nB1\nC1\n");

    const { snapshots } = await service.history!.listSnapshots(root, "notes.md");
    const oldest = snapshots[snapshots.length - 1]!;

    // Partial cherry-pick: keep A1 and C1, restore only B.
    const restored = await service.history!.restore({
      workdir: root,
      file: "notes.md",
      snapshotId: oldest.id,
      content: "A1\nB\nC1\n",
    });
    expect(restored.content).toBe("A1\nB\nC1\n");
    expect(await readFile(docPath, "utf8")).toBe("A1\nB\nC1\n");

    // Export twice: never overwrites, auto-increments filename.
    const exp1 = await service.history!.exportCopy({ workdir: root, file: "notes.md", snapshotId: oldest.id });
    const exp2 = await service.history!.exportCopy({ workdir: root, file: "notes.md", snapshotId: oldest.id });
    expect(exp1.exportedFile).not.toBe("notes.md");
    expect(exp2.exportedFile).not.toBe(exp1.exportedFile);
    expect(await readFile(join(root, exp1.exportedFile), "utf8")).toBe("A\nB\nC\n");
    expect(await readFile(join(root, exp2.exportedFile), "utf8")).toBe("A\nB\nC\n");
  });

  it("creates and restores multi-file LaTeX project milestones atomically across sub-files", async () => {
    const root = await makeWorkdir();
    await mkdir(join(root, "sections"), { recursive: true });
    await writeFile(
      join(root, "main.tex"),
      "\\documentclass{article}\n\\begin{document}\n\\input{sections/method}\n\\end{document}\n",
      "utf8",
    );
    await writeFile(join(root, "sections/method.tex"), "\\section{Method}\nDraft 1.\n", "utf8");

    const service = new CommentService({ defaultWorkdir: root });
    const created = await service.history!.createMilestone({
      workdir: root,
      file: "sections/method.tex",
      label: "Submission Ready",
      includeTexProject: true,
    });
    expect(created.entry.pinned).toBe(true);
    expect(created.group?.files.map((f) => f.file).sort()).toEqual(["main.tex", "sections/method.tex"]);

    // Modify both files.
    await service.saveDoc(root, "main.tex", "\\documentclass{article}\n% broken\n\\begin{document}\n\\end{document}\n");
    await service.saveDoc(root, "sections/method.tex", "\\section{Method}\nDraft 2 broken.\n");

    // Restore entire milestone group from the sub-file.
    const restored = await service.history!.restore({
      workdir: root,
      file: "sections/method.tex",
      snapshotId: created.entry.id,
      restoreGroup: true,
    });
    expect(restored.restoredFiles.sort()).toEqual(["main.tex", "sections/method.tex"]);
    expect(await readFile(join(root, "sections/method.tex"), "utf8")).toContain("Draft 1.");
    expect(await readFile(join(root, "main.tex"), "utf8")).toContain("\\input{sections/method}");
  });

  it("exposes read-only flat-schema doc_history_list and doc_history_read MCP tools", async () => {
    const root = await makeWorkdir();
    await writeFile(join(root, "essay.md"), "Line 1\nLine 2\n", "utf8");

    const service = new CommentService({ defaultWorkdir: root });
    await service.loadDoc(root, "essay.md");
    await service.saveDoc(root, "essay.md", "Line 1\nLine 2 changed\nLine 3\n");

    const tools = createCommentTools(service);
    expect(() => validateTools(tools)).not.toThrow();

    const listTool = tools.find((t) => t.name === "doc_history_list")!;
    const readTool = tools.find((t) => t.name === "doc_history_read")!;
    expect(listTool).toBeDefined();
    expect(readTool).toBeDefined();

    const listRes = (await listTool.execute({ file: "essay.md" })) as { snapshots: Array<{ id: string }> };
    expect(listRes.snapshots.length).toBeGreaterThanOrEqual(2);

    const oldestId = listRes.snapshots[listRes.snapshots.length - 1]!.id;
    const readRes = (await readTool.execute({ file: "essay.md", snapshotId: oldestId, diffWithCurrent: true })) as {
      content: string;
      unifiedDiff: string;
    };
    expect(readRes.content).toBe("Line 1\nLine 2\n");
    expect(readRes.unifiedDiff).toContain("-Line 2");
    expect(readRes.unifiedDiff).toContain("+Line 2 changed");
  });

  it("auto-clears rewritten ai_tone/rewrite marks while keeping reference marks, and extracts AI->Human edit pairs + humanEditsSinceLastAi", async () => {
    const root = await makeWorkdir();
    const docPath = join(root, "article.md");
    await writeFile(
      docPath,
      "# Paper\nThis groundbreaking paradigm significantly empowers modern AI systems.\nKeep this exact definition.\n",
      "utf8",
    );

    const sync = new DocSyncEngine({ debounceMs: 20, maxWaitMs: 60 });
    const service = new CommentService({ defaultWorkdir: root });
    service.attachSync(sync);

    const loaded = await service.loadDoc(root, "article.md");
    await sync.attach(root, "article.md", { baselineText: loaded.content });

    // Add both an actionable ai_tone mark and a reference keep mark
    await service.setMark({
      workdir: root,
      file: "article.md",
      kind: "ai_tone",
      quote: "This groundbreaking paradigm significantly empowers modern AI systems.",
    });
    await service.setMark({
      workdir: root,
      file: "article.md",
      kind: "keep",
      quote: "Keep this exact definition.",
    });

    // Simulate AI external write (still sounds AI-ish in another sentence)
    await writeFile(
      docPath,
      "# Paper\nThis revolutionary architecture dramatically enhances downstream generalization across complex scenarios.\nKeep this exact definition.\n",
      "utf8",
    );
    await sync.checkNow(root, "article.md");

    // Human manually rewrites that AI sentence to concrete, natural prose
    await service.saveDoc(
      root,
      "article.md",
      "# Paper\nOur offline distillation pipeline raises Macro-F1 by 16.09% on noisy logs.\nKeep this exact definition.\n",
    );

    // Actionable ai_tone mark was auto-cleared once rewritten; keep mark survives!
    const afterMarks = await service.listMarks(root, "article.md");
    expect(afterMarks.some((m) => m.kind === "ai_tone")).toBe(false);
    expect(afterMarks.some((m) => m.kind === "keep")).toBe(true);

    // Track 1/2: humanEditsSinceLastAi reports the manual rewrite AND inlines compact diff for small substantive edits
    const hist = await service.history!.listSnapshots(root, "article.md");
    expect(hist.humanEditsSinceLastAi).not.toBeNull();
    expect(hist.humanEditsSinceLastAi?.addedLines).toBeGreaterThanOrEqual(1);
    expect(hist.humanEditsSinceLastAi?.changedLineRanges.length).toBeGreaterThanOrEqual(1);
    expect(hist.humanEditsSinceLastAi?.inlineDiff).toContain("-This revolutionary architecture");
    expect(hist.humanEditsSinceLastAi?.inlineDiff).toContain("+Our offline distillation pipeline");

    // Trivial punctuation/whitespace-only manual edit must NOT populate inlineDiff
    const typoDoc = join(root, "typo.md");
    await writeFile(typoDoc, "# Title\nHello world.\n", "utf8");
    await service.loadDoc(root, "typo.md");
    await service.saveDoc(root, "typo.md", "# Title\nHello world!\n");
    const typoHist = await service.history!.listSnapshots(root, "typo.md");
    expect(typoHist.humanEditsSinceLastAi).not.toBeNull();
    expect(typoHist.humanEditsSinceLastAi?.inlineDiff).toBeUndefined();

    // Large manual rewrite (>25 changed lines) must omit inlineDiff and fall back to tool pointer
    const bigDoc = join(root, "big.md");
    await writeFile(bigDoc, Array.from({ length: 30 }, (_, i) => `Old line ${i + 1}`).join("\n") + "\n", "utf8");
    await service.loadDoc(root, "big.md");
    await service.saveDoc(root, "big.md", Array.from({ length: 30 }, (_, i) => `Rewritten line ${i + 1} with new content`).join("\n") + "\n");
    const bigHist = await service.history!.listSnapshots(root, "big.md");
    expect(bigHist.humanEditsSinceLastAi).not.toBeNull();
    expect(bigHist.humanEditsSinceLastAi?.addedLines).toBe(30);
    expect(bigHist.humanEditsSinceLastAi?.inlineDiff).toBeUndefined();

    // Track 3: doc_history_edit_pairs extracts the high-signal AI -> Human rewrite pair
    const tools = createCommentTools(service);
    expect(() => validateTools(tools)).not.toThrow();
    const pairsTool = tools.find((t) => t.name === "doc_history_edit_pairs")!;
    const pairsRes = (await pairsTool.execute({ file: "article.md" })) as {
      total: number;
      pairs: Array<{ beforeAi: string; afterHuman: string }>;
    };
    expect(pairsRes.total).toBeGreaterThanOrEqual(1);
    expect(pairsRes.pairs[0]!.beforeAi).toContain("revolutionary architecture");
    expect(pairsRes.pairs[0]!.afterHuman).toContain("Macro-F1 by 16.09%");

    sync.dispose();
  });

  it("aborts group restore before mutating primary if a sibling snapshot is missing, and never marks restored doc as external on reload", async () => {
    const root = await makeWorkdir();
    await mkdir(join(root, "sections"), { recursive: true });
    await writeFile(join(root, "main.tex"), "\\documentclass{article}\n\\begin{document}\n\\input{sections/a}\n\\end{document}\n", "utf8");
    await writeFile(join(root, "sections/a.tex"), "\\section{A}\nOriginal A.\n", "utf8");

    const service = new CommentService({ defaultWorkdir: root });
    const created = await service.history!.createMilestone({
      workdir: root,
      file: "sections/a.tex",
      label: "M1",
      includeTexProject: true,
    });

    await service.saveDoc(root, "main.tex", "\\documentclass{article}\n% v2\n\\begin{document}\n\\end{document}\n");
    await service.saveDoc(root, "sections/a.tex", "\\section{A}\nModified A.\n");

    // Corrupt sibling object blob on disk so sibling restore preflight fails
    const mainList = await service.history!.listSnapshots(root, "main.tex");
    const mainSnap = mainList.snapshots.find((s) => s.groupId === created.group!.groupId)!;
    const objPath = join(root, ".ds-comments", ".history", "objects", mainSnap.contentHash.slice(0, 2), `${mainSnap.contentHash}.gz`);
    await rm(objPath, { force: true });

    await expect(
      service.history!.restore({ workdir: root, file: "sections/a.tex", snapshotId: created.entry.id, restoreGroup: true }),
    ).rejects.toThrow(/aborted/i);
    // Primary file must remain completely untouched because preflight aborted first!
    expect(await readFile(join(root, "sections/a.tex"), "utf8")).toBe("\\section{A}\nModified A.\n");

    // Now test single-file full restore + reload: next loadDoc must NOT create an "external" snapshot
    await service.history!.restore({ workdir: root, file: "sections/a.tex", snapshotId: created.entry.id });
    const beforeReload = await service.history!.listSnapshots(root, "sections/a.tex");
    await service.loadDoc(root, "sections/a.tex");
    const afterReload = await service.history!.listSnapshots(root, "sections/a.tex");
    expect(afterReload.snapshots[0]!.id).toBe(beforeReload.snapshots[0]!.id);
    expect(afterReload.snapshots[0]!.reason).not.toBe("external");
  });

  it("keeps unchanged repeated actionable marks when surrounding text shifts, and extracts edit pairs on >2500-line docs across milestones", async () => {
    const root = await makeWorkdir();
    const docPath = join(root, "long.md");
    const filler = Array.from({ length: 2700 }, (_, i) => `Filler line ${i + 1} with stable wording.`).join("\n");
    const initial = `# Doc\nIntro line before.\nTarget phrase empowers workflows.\nTarget phrase empowers workflows.\n${filler}\n`;
    await writeFile(docPath, initial, "utf8");

    const sync = new DocSyncEngine({ debounceMs: 20, maxWaitMs: 60 });
    const service = new CommentService({ defaultWorkdir: root });
    service.attachSync(sync);
    const loaded = await service.loadDoc(root, "long.md");
    await sync.attach(root, "long.md", { baselineText: loaded.content });

    // Mark the second duplicate occurrence with ai_tone
    await service.setMark({
      workdir: root,
      file: "long.md",
      kind: "ai_tone",
      anchor: {
        exact: "Target phrase empowers workflows.",
        prefix: "Intro line before.\nTarget phrase empowers workflows.\n",
        suffix: "\nFiller line 1",
      },
    });

    // Change only surrounding context above so match score drops into 0.85..0.94 while exact phrase is untouched
    const contextEdited = `# Doc\nCompletely rewritten opening sentence here.\nTarget phrase empowers workflows.\nTarget phrase empowers workflows.\n${filler}\n`;
    await service.saveDoc(root, "long.md", contextEdited, { historyReason: "ai_edit" });
    const marksStillThere = await service.listMarks(root, "long.md");
    expect(marksStillThere.some((m) => m.kind === "ai_tone")).toBe(true);

    // Insert a milestone in the middle, then human rewrites a 2-line sentence near the bottom of the 2700-line doc
    await service.history!.createMilestone({ workdir: root, file: "long.md", label: "Checkpoint" });
    const humanEdited = contextEdited
      .replace("Completely rewritten opening sentence here.", "Measured latency fell from 420ms to 110ms on real logs.")
      .replace("Target phrase empowers workflows.\nTarget phrase empowers workflows.", "Plain sentence one.\nPlain sentence two.");
    await service.saveDoc(root, "long.md", humanEdited, { historyReason: "manual" });

    // Once the marked phrase itself is rewritten, ai_tone mark auto-clears!
    const marksAfterRewrite = await service.listMarks(root, "long.md");
    expect(marksAfterRewrite.some((m) => m.kind === "ai_tone")).toBe(false);

    // Edit-pair extraction succeeds on >2500-line doc AND bridges across the intermediate milestone!
    const pairResult = await service.history!.extractEditPairs({ workdir: root, file: "long.md", limit: 10 });
    expect(pairResult.pairs.length).toBeGreaterThanOrEqual(1);
    expect(pairResult.pairs[0]!.afterHuman).toContain("420ms to 110ms");

    // 1-char typo save should NOT be emitted as a style edit pair
    const typoEdited = humanEdited.replace("Measured latency fell", "Measured latenci fell");
    await service.saveDoc(root, "long.md", typoEdited, { historyReason: "manual" });
    const afterTypoPairs = await service.history!.extractEditPairs({ workdir: root, file: "long.md", limit: 10 });
    expect(afterTypoPairs.pairs.some((p) => p.afterHuman.includes("latenci") && p.beforeAi.includes("latency"))).toBe(false);

    sync.dispose();
  });

  it("does not strip real Markdown lines starting with `---` or `+++` when scanning unified diff hunks", async () => {
    const root = await makeWorkdir();
    await writeFile(join(root, "hr.md"), "# Section 1\n\nParagraph A.\n\nParagraph B.\n", "utf8");
    const service = new CommentService({ defaultWorkdir: root });
    await service.loadDoc(root, "hr.md");
    await service.saveDoc(root, "hr.md", "# Section 1\n\nParagraph A.\n\n--- old separator heading ---\n\nParagraph B.\n", { historyReason: "ai_edit" });
    // Human replaces a line starting with `---` with a line starting with `+++`
    await service.saveDoc(root, "hr.md", "# Section 1\n\nParagraph A.\n\n+++ new custom divider +++\n\nParagraph B.\n", { historyReason: "manual" });
    const summary = await service.history!.detectHumanEditsSinceLastAi(root, "hr.md");
    expect(summary).not.toBeNull();
    expect(summary!.removedLines).toBeGreaterThanOrEqual(1);
    expect(summary!.addedLines).toBeGreaterThanOrEqual(1);
    expect(summary!.inlineDiff).toContain("---- old separator heading ---");
    expect(summary!.inlineDiff).toContain("++++ new custom divider +++");
  });
});
