import { appendFile, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DocSyncEngine, HistoryStore, docKeyOf, historyRoot } from "../src/index.js";

const dirs: string[] = [];
async function makeWorkdir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ds-history-store-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe("HistoryStore", () => {
  it("deduplicates identical content and reads back gzipped blobs accurately", async () => {
    const root = await makeWorkdir();
    const store = new HistoryStore();

    const s1 = await store.record(root, "paper.md", "Line 1\nLine 2\n", { reason: "initial" });
    const s2 = await store.record(root, "paper.md", "Line 1\nLine 2\n", { reason: "manual" });
    const s3 = await store.record(root, "paper.md", "Line 1\nLine 2 edited\nLine 3\n", { reason: "external" });

    expect(s1).not.toBeNull();
    expect(s2?.id).toBe(s1?.id); // deduplicated
    expect(s3?.id).not.toBe(s1?.id);
    expect(s3?.addedLines).toBe(2);
    expect(s3?.removedLines).toBe(1);

    const list = await store.list(root, "paper.md");
    expect(list.map((e) => e.id)).toEqual([s3!.id, s1!.id]);

    const fetched = await store.get(root, "paper.md", s1!.id);
    expect(fetched?.content).toBe("Line 1\nLine 2\n");
  });

  it("coalesces frequent small manual saves within the window, but keeps distinct saves outside window", async () => {
    const root = await makeWorkdir();
    const store = new HistoryStore({ manualCoalesceMs: 5 * 60 * 1000, manualCoalesceLines: 30 });
    const t0 = new Date("2026-12-11T10:00:00Z");
    const t1 = new Date("2026-12-11T10:01:00Z");
    const t2 = new Date("2026-12-11T10:02:00Z");
    const t3 = new Date("2026-12-11T10:10:00Z");

    await store.record(root, "notes.md", "v0\n", { reason: "initial", now: t0 });
    const m1 = await store.record(root, "notes.md", "v1\n", { reason: "manual", now: t1 });
    const m2 = await store.record(root, "notes.md", "v2\n", { reason: "manual", now: t2 });
    const m3 = await store.record(root, "notes.md", "v3\n", { reason: "manual", now: t3 });

    expect(m2?.id).toBe(m1?.id); // coalesced into the same entry
    expect(m3?.id).not.toBe(m2?.id); // beyond 5-minute window

    const list = await store.list(root, "notes.md");
    expect(list).toHaveLength(3); // m3, m2(coalesced), initial
    const latestManual = await store.get(root, "notes.md", m1!.id);
    expect(latestManual?.content).toBe("v2\n");
  });

  it("prunes old auto snapshots past limit while keeping pinned milestones forever, and GCs old objects", async () => {
    const root = await makeWorkdir();
    const store = new HistoryStore({ maxAutoSnapshots: 3, gcGraceMs: 0 });

    const pinned = await store.record(root, "doc.md", "milestone text\n", {
      reason: "milestone",
      pinned: true,
      label: "First Draft",
      force: true,
    });
    for (let i = 1; i <= 5; i++) {
      await store.record(root, "doc.md", `version ${i}\n`, { reason: "external" });
    }

    const list = await store.list(root, "doc.md");
    expect(list).toHaveLength(4); // 1 pinned + 3 newest unpinned
    expect(list.some((e) => e.id === pinned!.id && e.pinned && e.label === "First Draft")).toBe(true);

    const removed = await store.gcUnreferencedObjects(root, Date.now() + 10_000);
    expect(removed).toBeGreaterThanOrEqual(0);
    // Pinned blob must remain readable after GC
    expect((await store.get(root, "doc.md", pinned!.id))?.content).toBe("milestone text\n");
  });

  it("tolerates corrupted JSONL lines and supports pin/label updates", async () => {
    const root = await makeWorkdir();
    const store = new HistoryStore();
    const s1 = await store.record(root, "a.md", "hello\n", { reason: "initial" });
    const logPath = join(historyRoot(root), "docs", `${docKeyOf("a.md")}.jsonl`);
    await appendFile(logPath, "{corrupted-json-line\n", "utf8");

    const updated = await store.update(root, "a.md", s1!.id, { pinned: true, label: "Saved Point" });
    expect(updated?.pinned).toBe(true);
    expect(updated?.label).toBe("Saved Point");

    const list = await store.list(root, "a.md", { milestonesOnly: true });
    expect(list).toHaveLength(1);
    expect(list[0]?.label).toBe("Saved Point");
  });

  it("never triggers DocSyncEngine.watchComments when writing history snapshots", async () => {
    const root = await makeWorkdir();
    await writeFile(join(root, "draft.md"), "initial\n", "utf8");
    const sync = new DocSyncEngine({ debounceMs: 20, maxWaitMs: 60 });
    const store = new HistoryStore();
    const events: unknown[] = [];
    sync.subscribe((e) => events.push(e));
    await sync.watchComments(root);

    await store.record(root, "draft.md", "initial\n", { reason: "initial" });
    await store.record(root, "draft.md", "second\n", { reason: "manual" });
    await new Promise((r) => setTimeout(r, 150));

    expect(events).toEqual([]);
    const historyFiles = await readdir(join(historyRoot(root), "docs"));
    expect(historyFiles.every((f) => f.endsWith(".jsonl"))).toBe(true);
    sync.dispose();
  });

  it("rejects symlinked history roots escaping workdir and discards corrupted object hashes", async () => {
    const root = await makeWorkdir();
    const outside = await makeWorkdir();
    await mkdir(join(root, ".ds-comments"), { recursive: true });
    await symlink(outside, join(root, ".ds-comments", ".history"));

    const store = new HistoryStore();
    await expect(store.record(root, "escape.md", "secret\n", { reason: "manual" })).rejects.toThrow(/symlink/i);

    // Corrupted object blob must return undefined on readObject()
    const cleanRoot = await makeWorkdir();
    const snap = await store.record(cleanRoot, "ok.md", "authentic text\n", { reason: "initial" });
    expect(snap).not.toBeNull();
    const objPath = join(historyRoot(cleanRoot), "objects", snap!.contentHash.slice(0, 2), `${snap!.contentHash}.gz`);
    await writeFile(objPath, gzipSync(Buffer.from("tampered text\n", "utf8")));
    expect(await store.readObject(cleanRoot, snap!.contentHash)).toBeUndefined();
  });
});
