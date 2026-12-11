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
});
