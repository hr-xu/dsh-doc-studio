import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommentService, DocSyncEngine, type DocStudioEvent } from "../src/index.js";

const dirs: string[] = [];

async function makeWorkspace(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "ds-perf-sync-")));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Host sync watcher sharing, sidecar echo suppression, compact SSE & protocol safety", () => {
  it("shares a single directory watcher across files in the same directory and releases it on detach", async () => {
    const root = await makeWorkspace();
    const engine = new DocSyncEngine({ debounceMs: 30, maxWaitMs: 120 });
    try {
      for (let i = 1; i <= 5; i++) {
        await writeFile(join(root, `doc-${i}.md`), `# Doc ${i}\n`, "utf8");
        await engine.attach(root, `doc-${i}.md`);
      }
      expect(engine.activeDirectoryWatcherCount).toBe(1);

      const seen: string[] = [];
      engine.subscribe((ev) => {
        if (ev.type === "sync") seen.push(ev.file);
      });
      await writeFile(join(root, "doc-3.md"), "# Doc 3 updated\n", "utf8");
      await vi.waitFor(() => expect(seen).toContain("doc-3.md"), { timeout: 2000 });

      for (let i = 1; i <= 5; i++) engine.detach(root, `doc-${i}.md`);
      expect(engine.activeDirectoryWatcherCount).toBe(0);
    } finally {
      engine.dispose();
    }
  });

  it("P0-01 & P0-02: preserves clean 3-way mergedText on compact secondary fetch and isolates clean readOnly callers from dirty tabs", async () => {
    const root = await makeWorkspace();
    const base = "line A\nline B\nline C\n";
    const local1 = "local A\nline B\nline C\n";
    const local2 = "local A2\nline B\nline C\n";
    const agent = "line A\nline B\nagent C\n";
    await writeFile(join(root, "merge.md"), base, "utf8");

    const engine = new DocSyncEngine({ debounceMs: 25, maxWaitMs: 90 });
    const service = new CommentService({ defaultWorkdir: root, history: false });
    service.attachSync(engine);
    try {
      await service.loadDoc(root, "merge.md");
      // Tab A marks document dirty with local1
      await service.watchSync(root, "merge.md", { editorDirty: true, localDraftText: local1 });

      // Agent modifies a different line on disk
      const syncEvents: DocStudioEvent[] = [];
      engine.subscribe((ev) => {
        if (ev.type === "sync") syncEvents.push(ev);
      });
      await writeFile(join(root, "merge.md"), agent, "utf8");
      await new Promise((r) => setTimeout(r, 180));
      expect(syncEvents.length).toBeGreaterThanOrEqual(1);

      // P0-01: After watcher advanced diskShadowHash, Tab A fetches full state for compact SSE
      const snapA1 = await service.watchSync(root, "merge.md", { editorDirty: true, localDraftText: local1, readOnly: true });
      expect(snapA1.hasExternalDiff).toBe(true);
      expect(snapA1.hasConflict).toBe(false);
      expect(snapA1.mergedText).toBe("local A\nline B\nagent C\n");

      // If Tab A continued typing to local2, secondary fetch must recompute fresh merge against local2
      const snapA2 = await service.watchSync(root, "merge.md", { editorDirty: true, localDraftText: local2, readOnly: true });
      expect(snapA2.mergedText).toBe("local A2\nline B\nagent C\n");

      // P0-02 multi-tab isolation: Clean Tab B fetching readOnly must NOT wipe Tab A's Host dirty state
      const snapB = await service.watchSync(root, "merge.md", { editorDirty: false, readOnly: true });
      expect(snapB.editorDirty).toBe(false);
      expect(snapB.mergedText).toBeUndefined();
      expect(engine.getState(root, "merge.md")?.editorDirty).toBe(true);
      expect(engine.getState(root, "merge.md")?.localDraftText).toBe(local1);

      // #W6 P0-01: Two dirty tabs concurrently reporting different drafts must NEVER cross-contaminate each other's mergedText
      const draftTabA = "tabA line A\nline B\nline C\n";
      const draftTabB = "tabB line A\nline B\nline C\n";
      const [resA, resB] = await Promise.all([
        service.watchSync(root, "merge.md", { editorDirty: true, localDraftText: draftTabA }),
        service.watchSync(root, "merge.md", { editorDirty: true, localDraftText: draftTabB }),
      ]);
      expect(resA.mergedText).toBe("tabA line A\nline B\nagent C\n");
      expect(resB.mergedText).toBe("tabB line A\nline B\nagent C\n");
    } finally {
      engine.dispose();
    }
  });

  it("#W6 P1-01: modifying a conflicting draft to eliminate the conflict yields identical non-conflict merge for both normal and readOnly checkNow", async () => {
    const root = await makeWorkspace();
    const base = "a\nb\nc\n";
    const agent = "agent\nb\nc\n";
    const conflictDraft = "humanA\nb\nc\n";
    const resolvedDraft = "a\nb\nhumanC\n";
    await writeFile(join(root, "conflict.md"), base, "utf8");

    const engine = new DocSyncEngine({ debounceMs: 25, maxWaitMs: 90 });
    const service = new CommentService({ defaultWorkdir: root, history: false });
    service.attachSync(engine);
    try {
      await service.loadDoc(root, "conflict.md");
      await service.watchSync(root, "conflict.md", { editorDirty: true, localDraftText: conflictDraft });
      await writeFile(join(root, "conflict.md"), agent, "utf8");

      const first = await service.watchSync(root, "conflict.md", { editorDirty: true, localDraftText: conflictDraft });
      expect(first.hasConflict).toBe(true);

      // User reverts line 1 and edits line 3 instead -> conflict is gone!
      const normal = await service.watchSync(root, "conflict.md", { editorDirty: true, localDraftText: resolvedDraft });
      const readOnly = await service.watchSync(root, "conflict.md", { editorDirty: true, localDraftText: resolvedDraft, readOnly: true });
      expect(normal.hasConflict).toBe(false);
      expect(normal.mergedText).toBe("agent\nb\nhumanC\n");
      expect(readOnly.hasConflict).toBe(false);
      expect(readOnly.mergedText).toBe("agent\nb\nhumanC\n");
    } finally {
      engine.dispose();
    }
  });

  it("P1-02B: checkNow running ahead of watcher still emits sync event for other subscribers", async () => {
    const root = await makeWorkspace();
    await writeFile(join(root, "race.md"), "v1\n", "utf8");
    const engine = new DocSyncEngine({ debounceMs: 500, maxWaitMs: 1000 });
    try {
      await engine.attach(root, "race.md");
      const emitted: string[] = [];
      engine.subscribe((ev) => {
        if (ev.type === "sync") emitted.push(ev.diskText);
      });

      await writeFile(join(root, "race.md"), "v2\n", "utf8");
      // Poll checkNow BEFORE the 500ms watcher debounce fires
      const snap = await engine.checkNow(root, "race.md");
      expect(snap.diskText).toBe("v2\n");
      expect(emitted).toEqual(["v2\n"]);
    } finally {
      engine.dispose();
    }
  });

  it("P1-04: watchTexProjectFiles registers unopened \\input subfiles so external edits fire sync events", async () => {
    const root = await makeWorkspace();
    await mkdir(join(root, "chapters"), { recursive: true });
    await writeFile(join(root, "main.tex"), "\\documentclass{article}\n\\begin{document}\n\\input{chapters/method}\n\\end{document}\n", "utf8");
    await writeFile(join(root, "chapters/method.tex"), "\\section{Method}\nInitial text.\n", "utf8");

    const engine = new DocSyncEngine({ debounceMs: 25, maxWaitMs: 90 });
    const service = new CommentService({ defaultWorkdir: root, history: false });
    service.attachSync(engine);
    try {
      await service.loadDoc(root, "main.tex");
      await service.watchTexProjectFiles(root, ["main.tex", "chapters/method.tex"]);
      // Let macOS FSEvents finish coalescing the initial directory/file creation before modifying.
      await new Promise((r) => setTimeout(r, 80));

      const syncedFiles: string[] = [];
      engine.subscribe((ev) => {
        if (ev.type === "sync") syncedFiles.push(ev.file);
      });

      await writeFile(join(root, "chapters/method.tex"), "\\section{Method}\nAgent revised method.\n", "utf8");
      await vi.waitFor(() => expect(syncedFiles).toContain("chapters/method.tex"), { timeout: 2000 });
    } finally {
      engine.dispose();
    }
  });

  it("P2-05: filters latest Host sidecar self-write echo but does NOT swallow an external revert to an earlier version", async () => {
    const root = await makeWorkspace();
    await writeFile(join(root, "note.md"), "Alpha beta gamma.\n", "utf8");
    const engine = new DocSyncEngine({ debounceMs: 20, maxWaitMs: 80 });
    const service = new CommentService({ defaultWorkdir: root, history: false });
    service.attachSync(engine);
    try {
      await service.loadDoc(root, "note.md");
      await new Promise((r) => setTimeout(r, 120));

      const commentEvents: DocStudioEvent[] = [];
      engine.subscribe((ev) => {
        if (ev.type === "comments") commentEvents.push(ev);
      });

      // Mutation A
      const r1 = await service.addThread({ workdir: root, file: "note.md", scope: "selection", quote: "Alpha", body: "Note A" });
      const sidecarPath = join(root, ".ds-comments", "note.md.json");
      const bodyA = await readFile(sidecarPath, "utf8");

      await new Promise((r) => setTimeout(r, 200));
      expect(commentEvents.length).toBe(1);
      expect(commentEvents[0]!.type === "comments" && commentEvents[0]!.reason).toBe("mutation");

      // Mutation B (updates latest self-write hash to B)
      await service.replyThread({ workdir: root, file: "note.md", threadId: r1.thread.id, body: "Note B" });
      await new Promise((r) => setTimeout(r, 200));
      expect(commentEvents.length).toBe(2);

      // External process restores A within selfWriteTtlMs: must NOT be swallowed as a self-write echo!
      await writeFile(sidecarPath, bodyA, "utf8");
      await vi.waitFor(() => expect(commentEvents.some((e) => e.type === "comments" && e.reason === "sidecar")).toBe(true), { timeout: 2000 });
    } finally {
      engine.dispose();
    }
  });

  it("P1-02A: lastEventId=now emits an immediate numeric ready cursor, skips replay, and compact=1 omits full texts", async () => {
    const root = await makeWorkspace();
    await writeFile(join(root, "big.md"), "Original content\n", "utf8");
    const engine = new DocSyncEngine({ debounceMs: 20, maxWaitMs: 80 });
    const service = new CommentService({ defaultWorkdir: root, history: false });
    service.attachSync(engine);
    try {
      await service.loadDoc(root, "big.md");
      await service.addThread({ workdir: root, file: "big.md", scope: "file", body: "Old note" });
      const seqBefore = engine.currentSeq();

      const ac = new AbortController();
      const req = new Request("http://localhost/api/doc-studio/events", { signal: ac.signal });
      const res = await service.events(
        req,
        new URLSearchParams({ workdir: root, lastEventId: "now", compact: "1" }),
        500,
      );
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();

      setTimeout(() => {
        void writeFile(join(root, "big.md"), "Huge external change ".repeat(200), "utf8");
      }, 40);

      let raw = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        raw += decoder.decode(value, { stream: true });
      }
      raw += decoder.decode();

      // Immediate numeric ready frame anchors cursor before any disconnect
      expect(raw).toContain(`id: ${seqBefore}\nevent: ready\n`);
      // Must NOT contain the old pre-connect comment event
      expect(raw).not.toContain("Old note");
      // Must contain the live compact sync event WITHOUT full document texts
      expect(raw).toContain("event: sync");
      expect(raw).toContain('"compact":true');
      expect(raw).not.toContain("Huge external change");
    } finally {
      engine.dispose();
    }
  });

  it("loadDocAnnotations reads both threads and marks in one pass", async () => {
    const root = await makeWorkspace();
    await writeFile(join(root, "paper.tex"), "\\section{Intro}\nImportant claim here.\n", "utf8");
    const service = new CommentService({ defaultWorkdir: root, history: false });
    await service.addThread({ workdir: root, file: "paper.tex", scope: "selection", quote: "Important claim", body: "Cite source" });
    await service.setMark({ workdir: root, file: "paper.tex", kind: "ai_tone", quote: "Important claim" });

    const snap = await service.loadDocAnnotations(root, "paper.tex");
    expect(snap.threads.length).toBe(1);
    expect(snap.marks.length).toBe(1);
    expect(snap.threads[0]!.resolvedRange?.startLine).toBe(2);
    expect(snap.marks[0]!.resolvedRange?.startLine).toBe(2);
  });
});
