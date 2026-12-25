import { describe, expect, it, afterEach } from "vitest";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommentService, DocSyncEngine, type DocStudioEvent, SIDECAR_DIR, WATCHLIST_FILENAME } from "../src/index.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

async function makeWorkspace() {
  const raw = await mkdtemp(join(tmpdir(), "ds-watchlist-"));
  const root = await realpath(raw);
  const sync = new DocSyncEngine({ debounceMs: 30, maxWaitMs: 120 });
  const service = new CommentService({ defaultWorkdir: root, history: false });
  service.attachSync(sync);
  cleanups.push(async () => {
    service.watchlist.dispose();
    sync.dispose();
    await rm(root, { recursive: true, force: true });
  });
  return { root, sync, service };
}

async function waitFor(pred: () => boolean | Promise<boolean>, timeoutMs = 2500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("waitFor timed out");
}

describe("WatchlistService", () => {
  it("persists explicit single-file rules, detects external edits without an open tab, and preserves baseline on loadDoc", async () => {
    const { root, sync, service } = await makeWorkspace();
    await writeFile(join(root, "draft.md"), "line 1\nline 2\n", "utf8");

    const events: DocStudioEvent[] = [];
    const unsub = sync.subscribe((ev) => events.push(ev));
    cleanups.push(async () => unsub());

    const added = await service.watchlist.add(root, { file: "draft.md" });
    expect(added.manifest.files).toEqual(["draft.md"]);
    expect(added.items).toHaveLength(1);
    expect(added.items[0]!.hasExternalDiff).toBe(false);
    expect(events.some((e) => e.type === "watchlist" && e.reason === "updated")).toBe(true);
    // Writing .watchlist.json must NEVER emit a bogus sidecar comments event.
    await new Promise((r) => setTimeout(r, 120));
    expect(events.some((e) => e.type === "comments" && e.file === ".watchlist")).toBe(false);

    // Simulate external AI edit while no tab has ever called loadDoc.
    await writeFile(join(root, "draft.md"), "line 1\nline 2 edited by AI\n", "utf8");
    await waitFor(async () => {
      const st = await service.watchlist.getStatus(root);
      return st.items[0]?.hasExternalDiff === true;
    });

    // Opening the doc later must keep the pre-edit baseline so diff review works immediately.
    await service.loadDoc(root, "draft.md");
    const snap = await service.watchSync(root, "draft.md", { readOnly: true });
    expect(snap.hasExternalDiff).toBe(true);
    expect(snap.baselineText).toBe("line 1\nline 2\n");
    expect(snap.diskText).toBe("line 1\nline 2 edited by AI\n");
  });

  it("refuses to silently overwrite a corrupted .watchlist.json", async () => {
    const { root, service } = await makeWorkspace();
    await mkdir(join(root, SIDECAR_DIR), { recursive: true });
    const manifestPath = join(root, SIDECAR_DIR, WATCHLIST_FILENAME);
    await writeFile(manifestPath, "{ not valid json", "utf8");

    await expect(service.watchlist.getStatus(root)).rejects.toMatchObject({
      status: 409,
      code: "WATCHLIST_CORRUPTED",
    });
    expect(await readFile(manifestPath, "utf8")).toBe("{ not valid json");
  });

  it("rejects path traversal and symlink escapes", async () => {
    const { root, service } = await makeWorkspace();
    const outsideRaw = await mkdtemp(join(tmpdir(), "ds-outside-"));
    const outside = await realpath(outsideRaw);
    cleanups.push(async () => rm(outside, { recursive: true, force: true }));
    await writeFile(join(outside, "secret.md"), "secret", "utf8");
    await symlink(join(outside, "secret.md"), join(root, "link.md"));

    await expect(service.watchlist.add(root, { file: "../outside.md" })).rejects.toThrow();
    await expect(service.watchlist.add(root, { file: "link.md" })).rejects.toThrow();
  });

  it("watches a directory, discovers newly created files as isNew, and clears isNew on resetBaseline or save", async () => {
    const { root, sync, service } = await makeWorkspace();
    await mkdir(join(root, "paper"), { recursive: true });
    await mkdir(join(root, "paper", ".hidden"), { recursive: true });
    await writeFile(join(root, "paper", "intro.tex"), "\\section{Intro}\n", "utf8");
    await writeFile(join(root, "paper", ".hidden", "skip.tex"), "hidden", "utf8");

    const added = await service.watchlist.add(root, { dir: "paper" });
    expect(added.manifest.dirs).toEqual(["paper"]);
    expect(added.items.map((i) => i.file)).toEqual(["paper/intro.tex"]);
    expect(added.items[0]!.source).toBe("dir");
    expect(added.items[0]!.sourceDir).toBe("paper");

    // Allow chokidar watcher on `paper` to settle on macOS FSEvents before creating a new file.
    await new Promise((r) => setTimeout(r, 120));

    const dirEvents: DocStudioEvent[] = [];
    const unsub = sync.subscribe((ev) => {
      if (ev.type === "watchlist" && ev.reason === "dir_change") dirEvents.push(ev);
    });
    cleanups.push(async () => unsub());

    await writeFile(join(root, "paper", "method.tex"), "\\section{Method}\n", "utf8");
    await waitFor(async () => {
      const st = await service.watchlist.getStatus(root);
      const m = st.items.find((i) => i.file === "paper/method.tex");
      return Boolean(m?.isNew && m.hasExternalDiff);
    });
    expect(dirEvents.some((e) => e.type === "watchlist" && e.file === "paper/method.tex")).toBe(true);

    // Re-baselining clears both isNew and hasExternalDiff.
    const reset = await service.watchlist.resetBaseline(root, ["paper/method.tex"]);
    expect(reset.resetCount).toBe(1);
    const afterReset = reset.items.find((i) => i.file === "paper/method.tex");
    expect(afterReset?.isNew).toBe(false);
    expect(afterReset?.hasExternalDiff).toBe(false);
  });

  it("skips dirty editors during resetBaseline and preserves non-clean items during clearClean", async () => {
    const { root, sync, service } = await makeWorkspace();
    await writeFile(join(root, "clean.md"), "clean\n", "utf8");
    await writeFile(join(root, "commented.md"), "has comment\n", "utf8");
    await writeFile(join(root, "dirty.md"), "initial\n", "utf8");

    await service.watchlist.add(root, { file: "clean.md" });
    await service.watchlist.add(root, { file: "commented.md" });
    await service.watchlist.add(root, { file: "dirty.md" });

    await service.addThread({ workdir: root, file: "commented.md", scope: "file", body: "Please tighten intro", author: "user", role: "human" });
    sync.setDirty(root, "dirty.md", true, "unsaved human typing\n");

    const reset = await service.watchlist.resetBaseline(root);
    expect(reset.skippedDirtyCount).toBe(1);
    expect(sync.getState(root, "dirty.md")?.editorDirty).toBe(true);
    expect(sync.getState(root, "dirty.md")?.localDraftText).toBe("unsaved human typing\n");

    // Clean only removes `clean.md` (and `dirty.md` has no diff/comments, so let's verify commented.md stays!).
    await writeFile(join(root, "dirty.md"), "external edit\n", "utf8");
    await waitFor(async () => (await service.watchlist.getStatus(root)).items.find((i) => i.file === "dirty.md")?.hasExternalDiff === true);

    const cleared = await service.watchlist.clearClean(root);
    expect(cleared.removedCount).toBe(1);
    expect(cleared.manifest.files).toEqual(["commented.md", "dirty.md"]);
    const commentedStatus = cleared.items.find((i) => i.file === "commented.md");
    expect(commentedStatus?.openCommentCount).toBe(1);
  });

  it("P0-2: re-adding a removed file establishes a fresh baseline from current disk content instead of reviving stale diff", async () => {
    const { root, service } = await makeWorkspace();
    await writeFile(join(root, "doc.md"), "v1\n", "utf8");
    await service.watchlist.add(root, { file: "doc.md" });
    await new Promise((r) => setTimeout(r, 80));

    await writeFile(join(root, "doc.md"), "v2 from AI\n", "utf8");
    await waitFor(async () => (await service.watchlist.getStatus(root)).items[0]?.hasExternalDiff === true);

    await service.watchlist.remove(root, { file: "doc.md" });
    const readded = await service.watchlist.add(root, { file: "doc.md" });
    expect(readded.items).toHaveLength(1);
    expect(readded.items[0]!.hasExternalDiff).toBe(false);
    expect(readded.items[0]!.isNew).toBe(false);
  });

  it("supports excluding and re-including an individual file under a watched directory, and recovers corrupted manifests with backup", async () => {
    const { root, service } = await makeWorkspace();
    await mkdir(join(root, "notes"), { recursive: true });
    await writeFile(join(root, "notes", "a.md"), "A\n", "utf8");
    await writeFile(join(root, "notes", "b.md"), "B\n", "utf8");

    await service.watchlist.add(root, { dir: "notes" });
    const excluded = await service.watchlist.remove(root, { file: "notes/a.md" });
    expect(excluded.manifest.dirs).toEqual(["notes"]);
    expect(excluded.manifest.ignoredFiles).toEqual(["notes/a.md"]);
    expect(excluded.items.map((i) => i.file)).toEqual(["notes/b.md"]);

    const restored = await service.watchlist.add(root, { file: "notes/a.md" });
    expect(restored.manifest.ignoredFiles).toEqual([]);
    expect(restored.items.map((i) => i.file)).toEqual(["notes/a.md", "notes/b.md"]);

    // R-5: recoverCorrupted refuses to wipe a healthy manifest.
    await expect(service.watchlist.recoverCorrupted(root)).rejects.toMatchObject({
      status: 409,
      code: "WATCHLIST_NOT_CORRUPTED",
    });

    // Corrupt manifest and verify recoverCorrupted backs it up as `.bak` before resetting.
    const manifestPath = join(root, SIDECAR_DIR, WATCHLIST_FILENAME);
    await writeFile(manifestPath, "corrupted!!!", "utf8");
    const recovered = await service.watchlist.recoverCorrupted(root);
    expect(recovered.backupFile).toMatch(/^\.ds-comments\/\.watchlist\.corrupted\..+\.bak$/);
    expect(await readFile(join(root, recovered.backupFile!), "utf8")).toBe("corrupted!!!");
    expect(recovered.manifest.files).toEqual([]);
    expect(recovered.manifest.dirs).toEqual([]);
  });

  it("R-1 + R-4: adding a file or dir preserves active pending diffs on already-open tabs, while remove keeps active tab sync alive", async () => {
    const { root, service } = await makeWorkspace();
    await mkdir(join(root, "chapter"), { recursive: true });
    await writeFile(join(root, "chapter", "open.md"), "original\n", "utf8");

    // Open in a tab BEFORE it is ever in the watchlist, then AI edits it on disk.
    await service.loadDoc(root, "chapter/open.md");
    await new Promise((r) => setTimeout(r, 80));
    await writeFile(join(root, "chapter", "open.md"), "original\nAI addition\n", "utf8");
    await waitFor(async () => (await service.watchSync(root, "chapter/open.md", { readOnly: true })).hasExternalDiff === true);

    // Explicitly adding the file (or auto-adding on send-to-AI) must NOT wipe the pending diff!
    const addedFile = await service.watchlist.add(root, { file: "chapter/open.md" });
    expect(addedFile.items.find((i) => i.file === "chapter/open.md")?.hasExternalDiff).toBe(true);
    const snapAfterFileAdd = await service.watchSync(root, "chapter/open.md", { readOnly: true });
    expect(snapAfterFileAdd.hasExternalDiff).toBe(true);
    expect(snapAfterFileAdd.baselineText).toBe("original\n");

    // Adding the enclosing dir must also preserve existing active diffs.
    const addedDir = await service.watchlist.add(root, { dir: "chapter" });
    expect(addedDir.items.find((i) => i.file === "chapter/open.md")?.hasExternalDiff).toBe(true);

    // R-4: Removing from watchlist while the tab has pending diff keeps its sync entry alive for the open tab,
    // AND re-adding it later establishes a fresh baseline (P0-2).
    await service.watchlist.remove(root, { file: "chapter/open.md" });
    expect((await service.watchSync(root, "chapter/open.md", { readOnly: true })).hasExternalDiff).toBe(true);
    const readded = await service.watchlist.add(root, { file: "chapter/open.md" });
    expect(readded.items.find((i) => i.file === "chapter/open.md")?.hasExternalDiff).toBe(false);
  });
});
