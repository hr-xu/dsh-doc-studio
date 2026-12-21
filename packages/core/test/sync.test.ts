import { mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CommentService } from "../src/comments/service.js";
import { DocSyncEngine, merge3, type DocStudioEvent } from "../src/sync/engine.js";

const FAST = { debounceMs: 20, maxWaitMs: 80, selfWriteTtlMs: 400, retryCount: 3, retryDelayMs: 10 };

let root: string;
let engine: DocSyncEngine;
let service: CommentService;
let events: DocStudioEvent[];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ds-sync-")));
  engine = new DocSyncEngine(FAST);
  service = new CommentService({ defaultWorkdir: root });
  service.attachSync(engine);
  events = [];
  engine.subscribe((event) => events.push(event));
  await writeFile(join(root, "a.md"), "# Title\n\nFirst paragraph.\n\nSecond paragraph.\n\nThird paragraph.\n");
});
afterEach(async () => {
  engine.dispose();
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out; events so far: ${JSON.stringify(events.map((e) => e.type))}`);
    await sleep(10);
  }
}
const syncEvents = () => events.filter((e) => e.type === "sync");

describe("DocSyncEngine · steps 1–5 (watch, debounce, hash, echo filter)", () => {
  it("detects a direct external write as hasExternalDiff (content hash only)", async () => {
    await service.loadDoc(undefined, "a.md");
    expect(engine.getState(root, "a.md")).toMatchObject({ approvedBaselineHash: expect.any(String), editorDirty: false });
    await writeFile(join(root, "a.md"), "# Title\n\nFirst paragraph, edited by Codex.\n\nSecond paragraph.\n\nThird paragraph.\n");
    await waitFor(() => syncEvents().length > 0);
    const event = syncEvents()[0]!;
    expect(event).toMatchObject({ workdir: root, file: "a.md", hasExternalDiff: true, editorDirty: false, hasConflict: false });
    expect(event.diskText).toContain("edited by Codex");
    expect(event.baselineText).toContain("First paragraph.");
  });

  it("detects an atomic `.tmp` + rename replacement (directory watch, not inode)", async () => {
    await service.loadDoc(undefined, "a.md");
    await writeFile(join(root, "a.md.tmp"), "# Title\n\nReplaced atomically.\n");
    await rename(join(root, "a.md.tmp"), join(root, "a.md"));
    await waitFor(() => syncEvents().length > 0);
    expect(syncEvents()[0]).toMatchObject({ hasExternalDiff: true });
  });

  it("ignores the plugin's own writes (recentSelfWriteHashes TTL) and emits nothing", async () => {
    await service.loadDoc(undefined, "a.md");
    const next = "# Title\n\nFirst paragraph.\n\nSecond paragraph, saved by the human.\n\nThird paragraph.\n";
    engine.recordSelfWrite(root, "a.md", next);
    await writeFile(join(root, "a.md"), next);
    await sleep(250);
    expect(syncEvents()).toHaveLength(0);
    // After the TTL expires the shadow still matches, so no echo either.
    await sleep(FAST.selfWriteTtlMs + 50);
    expect(syncEvents()).toHaveLength(0);
  });

  it("emits hasExternalDiff: false when an external tool reverts the file to the approved baseline", async () => {
    await service.loadDoc(undefined, "a.md");
    const baseline = await readFile(join(root, "a.md"), "utf8");
    await writeFile(join(root, "a.md"), "# Title\n\nExternal edit.\n");
    await waitFor(() => syncEvents().length > 0);
    expect(syncEvents()[0]!.hasExternalDiff).toBe(true);
    await sleep(FAST.maxWaitMs + 50);
    await writeFile(join(root, "a.md"), baseline);
    await waitFor(() => syncEvents().length > 1);
    const last = syncEvents().at(-1)!;
    expect(last.hasExternalDiff).toBe(false);
    expect(last.diskText).toBe(baseline);
  });

  it("saveDoc refreshes the baseline without a self-loop Diff; sync/resolve writes the bytes back", async () => {
    await service.loadDoc(undefined, "a.md");
    const saved = await service.saveDoc(undefined, "a.md", "# Title\n\nHuman edit.\n");
    await sleep(250);
    expect(syncEvents()).toHaveLength(0);
    expect(engine.getState(root, "a.md")!.approvedBaselineHash).toBe(saved.baselineHash);

    // An external change arrives, then the human rejects it chunk by chunk.
    await writeFile(join(root, "a.md"), "# Title\n\nHuman edit.\n\nInjected by agent.\n");
    await waitFor(() => syncEvents().length > 0);
    const approved = "# Title\n\nHuman edit.\n";
    const resolved = await service.resolveSync(undefined, "a.md", { content: approved, baselineContent: approved, remainingChunks: 1 });
    expect(resolved.hasExternalDiff).toBe(true);
    expect(await readFile(join(root, "a.md"), "utf8")).toBe(approved);
    await service.resolveSync(undefined, "a.md", { content: approved, baselineContent: approved, remainingChunks: 0 });
    await sleep(250);
    // Final resolve broadcasts hasExternalDiff: false and evicts stale diff events from replay,
    // while the self-write echo produces no spurious hasExternalDiff: true event.
    expect(syncEvents().filter((e) => e.hasExternalDiff)).toHaveLength(1);
    expect(syncEvents().at(-1)).toMatchObject({ hasExternalDiff: false, diskText: approved });
    expect(engine.replay(root, 0).some((e) => e.type === "sync" && e.file === "a.md" && e.hasExternalDiff)).toBe(false);
    expect(await service.watchSync(undefined, "a.md")).toMatchObject({ hasExternalDiff: false, hasConflict: false, diskText: approved });
  });
});

describe("DocSyncEngine · step 6 (dirty editor, node-diff3 three-way merge)", () => {
  it("merges non-overlapping external edits into the dirty draft without conflict", async () => {
    await service.loadDoc(undefined, "a.md");
    const draft = "# Title\n\nFirst paragraph (human is typing here).\n\nSecond paragraph.\n\nThird paragraph.\n";
    await service.watchSync(undefined, "a.md", { editorDirty: true, localDraftText: draft });
    await writeFile(join(root, "a.md"), "# Title\n\nFirst paragraph.\n\nSecond paragraph.\n\nThird paragraph, edited by the agent.\n");
    await waitFor(() => syncEvents().length > 0);
    const event = syncEvents()[0]!;
    expect(event).toMatchObject({ editorDirty: true, hasConflict: false, conflictCount: 0, hasExternalDiff: true });
    expect(event.mergedText).toContain("human is typing here");
    expect(event.mergedText).toContain("edited by the agent");
  });

  it("flags a conflict on the same line and never drops the human's text", async () => {
    await service.loadDoc(undefined, "a.md");
    const draft = "# Title\n\nFirst paragraph rewritten by the human.\n\nSecond paragraph.\n\nThird paragraph.\n";
    await service.watchSync(undefined, "a.md", { editorDirty: true, localDraftText: draft });
    await writeFile(join(root, "a.md"), "# Title\n\nFirst paragraph rewritten by the agent.\n\nSecond paragraph.\n\nThird paragraph.\n");
    await waitFor(() => syncEvents().length > 0);
    const event = syncEvents()[0]!;
    expect(event).toMatchObject({ hasConflict: true, hasExternalDiff: true });
    expect(event.conflictCount).toBeGreaterThan(0);
    expect(event.mergedText).toContain("rewritten by the human");
    expect(event.mergedText).not.toContain("rewritten by the agent");
    expect(event.diskText).toContain("rewritten by the agent");
  });

  it("merge3 is a pure line-level diff3 (a = draft, o = base, b = disk)", () => {
    const base = "a\nb\nc\nd\ne\n";
    expect(merge3(base, "A\nb\nc\nd\ne\n", "a\nb\nc\nd\nE\n")).toEqual({ mergedText: "A\nb\nc\nd\nE\n", conflictCount: 0 });
    expect(merge3(base, "A\nb\nc\nd\ne\n", "X\nb\nc\nd\ne\n").conflictCount).toBe(1);
  });

  it("clears editorDirty & localDraftText after saveDoc or resolve so subsequent AI edits never trigger false conflicts", async () => {
    await service.loadDoc(undefined, "a.md");
    const draft1 = "# Title\n\nHuman edited paragraph one.\n";
    engine.setDirty(root, "a.md", true, draft1);
    expect(engine.getState(root, "a.md")?.editorDirty).toBe(true);

    // 1. Human presses Cmd+S -> saveDoc calls recordSelfWrite(..., { updateBaseline: true })
    await service.saveDoc(undefined, "a.md", draft1);
    expect(engine.getState(root, "a.md")?.editorDirty).toBe(false);
    expect(engine.getState(root, "a.md")?.localDraftText).toBeUndefined();

    // 2. Later, AI modifies the exact same paragraph on disk while the human hasn't edited anything
    const aiEdit1 = "# Title\n\nAI revised paragraph one cleanly.\n";
    await writeFile(join(root, "a.md"), aiEdit1);
    const snap1 = await engine.checkNow(root, "a.md");
    expect(snap1.hasConflict).toBe(false);
    expect(snap1.hasExternalDiff).toBe(true);
    expect(snap1.diskText).toBe(aiEdit1);

    // 3. Even if a stale dirty state existed before resolve(), resolve() must also clear editorDirty
    engine.setDirty(root, "a.md", true, "# Title\n\nStale local draft.\n");
    await engine.resolve(root, "a.md", { content: aiEdit1, baselineContent: aiEdit1, remainingChunks: 0 });
    expect(engine.getState(root, "a.md")?.editorDirty).toBe(false);
    expect(engine.getState(root, "a.md")?.localDraftText).toBeUndefined();

    const aiEdit2 = "# Title\n\nSecond AI revision.\n";
    await writeFile(join(root, "a.md"), aiEdit2);
    const snap2 = await engine.checkNow(root, "a.md");
    expect(snap2.hasConflict).toBe(false);
    expect(snap2.hasExternalDiff).toBe(true);
  });

  it("recordSelfWrite without commitSelfWrite preserves baseline & dirty state if disk write fails", async () => {
    await service.loadDoc(undefined, "a.md");
    const origBaseline = engine.getState(root, "a.md")!.approvedBaselineHash;
    const draft = "# Title\n\nUnsaved human draft.\n";
    engine.setDirty(root, "a.md", true, draft);

    // Pre-write echo filter only — simulates atomicWrite failing before commitSelfWrite runs
    engine.recordSelfWrite(root, "a.md", draft);
    expect(engine.getState(root, "a.md")?.approvedBaselineHash).toBe(origBaseline);
    expect(engine.getState(root, "a.md")?.editorDirty).toBe(true);
    expect(engine.getState(root, "a.md")?.localDraftText).toBe(draft);

    // Once disk write succeeds, commitSelfWrite advances baseline and clears dirty state
    await writeFile(join(root, "a.md"), draft);
    engine.commitSelfWrite(root, "a.md", draft);
    expect(engine.getState(root, "a.md")?.approvedBaselineHash).not.toBe(origBaseline);
    expect(engine.getState(root, "a.md")?.editorDirty).toBe(false);
    expect(engine.getState(root, "a.md")?.localDraftText).toBeUndefined();
  });
});

describe("DocSyncEngine · comments events", () => {
  it("broadcasts Host mutations and external sidecar writes", async () => {
    await service.loadDoc(undefined, "a.md");
    const { thread } = await service.addThread({ file: "a.md", quote: "Second paragraph", body: "check this" });
    const mutations = events.filter((e) => e.type === "comments");
    expect(mutations.at(-1)).toMatchObject({ type: "comments", file: "a.md", reason: "mutation" });

    // External stdio MCP process rewrites the sidecar JSON.
    const sidecar = JSON.parse(await readFile(join(root, ".ds-comments", "a.md.json"), "utf8"));
    sidecar.threads[0].messages.push({ id: "m_ext", author: "codex", role: "agent", body: "done", createdAt: new Date().toISOString() });
    await writeFile(join(root, ".ds-comments", "a.md.tmp.json"), JSON.stringify(sidecar));
    await rename(join(root, ".ds-comments", "a.md.tmp.json"), join(root, ".ds-comments", "a.md.json"));
    await waitFor(() => events.some((e) => e.type === "comments" && e.reason === "sidecar"));
    const refreshed = await service.listThreads(undefined, "a.md");
    expect(refreshed.find((t) => t.id === thread.id)!.messages.at(-1)!.author).toBe("codex");
  });

  it("replays the ring buffer after lastEventId and dispose() stops everything", async () => {
    await service.loadDoc(undefined, "a.md");
    await service.addThread({ file: "a.md", quote: "Second paragraph", body: "x" });
    const first = engine.replay(root, 0);
    expect(first.length).toBeGreaterThanOrEqual(1);
    const after = engine.replay(root, first.at(-1)!.seq);
    expect(after).toEqual([]);
    engine.dispose();
    await writeFile(join(root, "a.md"), "changed after dispose\n");
    await sleep(200);
    expect(syncEvents()).toHaveLength(0);
    await expect(engine.attach(root, "a.md")).rejects.toThrow(/disposed/);
  });
});

