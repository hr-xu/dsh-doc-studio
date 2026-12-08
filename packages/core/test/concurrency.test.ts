import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CommentService, sha256 } from "../src/comments/service.js";
import { InlineBlockCommentAdapter } from "../src/comments/adapters/inline.js";
import { DocSyncEngine } from "../src/sync/engine.js";
import { lockPathFor, readLockHolder, withFileLock } from "../src/comments/lock.js";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
const coreDist = join(repo, "dist", "index.js");

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ds-conc-"));
  await writeFile(join(root, "doc.md"), "# Doc\n\nAlpha paragraph.\n\nBeta paragraph.\n\nGamma paragraph.\n");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("concurrent mutations · in-process", () => {
  it("two service instances adding 10 threads each lose nothing", async () => {
    const a = new CommentService({ defaultWorkdir: root });
    const b = new CommentService({ defaultWorkdir: root });
    const bodies = Array.from({ length: 20 }, (_, i) => `note ${i}`);
    await Promise.all(bodies.map((body, i) => (i % 2 ? a : b).addThread({ file: "doc.md", quote: "paragraph", body })));
    const stored = JSON.parse(await readFile(join(root, ".ds-comments", "doc.md.json"), "utf8"));
    expect(stored.threads).toHaveLength(20);
    expect(new Set(stored.threads.map((t: { id: string }) => t.id)).size).toBe(20);
    expect((await a.listThreads(undefined, "doc.md", { status: "all" })).map((t) => t.id)).toHaveLength(20);
  });

  it("concurrent reply / edit / delete on one thread converge without losing the final state", async () => {
    const a = new CommentService({ defaultWorkdir: root });
    const b = new CommentService({ defaultWorkdir: root });
    const { thread } = await a.addThread({ file: "doc.md", quote: "Alpha paragraph", body: "root" });
    const rootMessage = thread.messages[0]!;
    await Promise.all([
      ...Array.from({ length: 6 }, (_, i) => (i % 2 ? a : b).replyThread({ file: "doc.md", threadId: thread.id, body: `reply ${i}` })),
      a.editMessage({ file: "doc.md", threadId: thread.id, messageId: rootMessage.id, body: "root (edited)" }),
    ]);
    const after = (await b.listThreads(undefined, "doc.md"))[0]!;
    expect(after.messages).toHaveLength(7);
    expect(after.messages[0]!.body).toBe("root (edited)");
    const last = after.messages.at(-1)!;
    await Promise.all([
      b.deleteMessage({ file: "doc.md", threadId: thread.id, messageId: last.id }),
      a.replyThread({ file: "doc.md", threadId: thread.id, body: "after delete" }),
    ]);
    const final = (await a.listThreads(undefined, "doc.md"))[0]!;
    expect(final.messages.some((m) => m.id === last.id)).toBe(false);
    expect(final.messages.at(-1)!.body).toBe("after delete");
  });

  it("restores a single deleted message next to other replies, and re-creates a fully removed thread", async () => {
    const service = new CommentService({ defaultWorkdir: root });
    const { thread } = await service.addThread({ file: "doc.md", quote: "Beta paragraph", body: "q" });
    const reply = await service.replyThread({ file: "doc.md", threadId: thread.id, body: "a1", author: "codex" });
    const q = reply.thread.messages[0]!;
    const removed = await service.deleteMessage({ file: "doc.md", threadId: thread.id, messageId: q.id });
    expect(removed.thread!.messages.map((m) => m.body)).toEqual(["a1"]);
    const restored = await service.restoreMessage({ file: "doc.md", thread: removed.thread!, message: removed.deletedMessage });
    expect(restored.thread.messages.map((m) => m.body)).toEqual(["q", "a1"]);
    await expect(service.restoreMessage({ file: "doc.md", thread: removed.thread!, message: { id: "", author: "x", role: "human", body: "", createdAt: "" } })).rejects.toMatchObject({ status: 400 });

    const gone = await service.deleteThread({ file: "doc.md", threadId: thread.id });
    const back = await service.restoreMessage({ file: "doc.md", thread: gone.removed, message: q });
    expect(back.thread.id).toBe(thread.id);
    expect(back.thread.messages.map((m) => m.body)).toEqual(["q"]);
  });

  it("never rewrites an inline-mode document from a stale copy (external write during the mutation)", async () => {
    const service = new CommentService({ defaultWorkdir: root });
    await service.setStorageMode(undefined, "doc.md", "inline");
    const { thread } = await service.addThread({ file: "doc.md", quote: "Alpha paragraph", body: "x" });
    const withBlocks = await readFile(join(root, "doc.md"), "utf8");
    const originalStrip = InlineBlockCommentAdapter.prototype.strip;
    let injected = false;
    InlineBlockCommentAdapter.prototype.strip = function (this: InlineBlockCommentAdapter, text: string) {
      if (!injected) {
        injected = true;
        // A non-cooperative editor rewrites the file while the comment mutation is in flight.
        void writeFile(join(root, "doc.md"), `${withBlocks}\nAppended by another editor.\n`);
      }
      return originalStrip.call(this, text);
    };
    try {
      await expect(service.replyThread({ file: "doc.md", threadId: thread.id, body: "late" })).rejects.toMatchObject({ status: 409, code: "VERSION_CONFLICT" });
    } finally {
      InlineBlockCommentAdapter.prototype.strip = originalStrip;
    }
    await new Promise((r) => setTimeout(r, 50));
    expect(await readFile(join(root, "doc.md"), "utf8")).toContain("Appended by another editor");
    // Retrying after the external write succeeds against the fresh text.
    const retried = await service.replyThread({ file: "doc.md", threadId: thread.id, body: "late" });
    expect(retried.thread.messages.at(-1)!.body).toBe("late");
  });

  it("breaks a lock whose holder process is gone, and releases its own lock afterwards", async () => {
    const service = new CommentService({ defaultWorkdir: root });
    const abs = join(root, "doc.md");
    await writeFile(lockPathFor(abs), "999999:dead-token");
    const old = new Date(Date.now() - 60_000);
    await utimes(lockPathFor(abs), old, old);
    const { thread } = await service.addThread({ file: "doc.md", quote: "Gamma paragraph", body: "x" });
    expect(thread.status).toBe("open");
    await expect(readFile(lockPathFor(abs), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("never breaks a lock whose holder is alive, however old it is", async () => {
    const abs = join(root, "doc.md");
    await writeFile(lockPathFor(abs), `${process.pid}:live`);
    const old = new Date(Date.now() - 60_000);
    await utimes(lockPathFor(abs), old, old);
    await expect(withFileLock(abs, async () => 1, { timeoutMs: 120, pollMs: 10, isAlive: () => true })).rejects.toMatchObject({ code: "LOCK_TIMEOUT", status: 423 });
    // The live holder's lock is untouched.
    expect((await readFile(lockPathFor(abs), "utf8")).trim()).toBe(`${process.pid}:live`);
    await rm(lockPathFor(abs), { force: true });
  });

  it("a holder never removes a successor's lock when it releases late", async () => {
    const abs = join(root, "doc.md");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const first = withFileLock(abs, () => gate, { timeoutMs: 500, pollMs: 5, isAlive: () => false });
    // Wait until the first holder owns the lock, then simulate a dead-holder break by a third party
    // that leaves a *new* owner's lock behind before the first holder gets to release.
    while (!(await readLockHolder(abs))) await new Promise((r) => setTimeout(r, 5));
    const successor = "424242:successor";
    await writeFile(lockPathFor(abs), successor);
    release();
    await first;
    expect((await readFile(lockPathFor(abs), "utf8")).trim()).toBe(successor);
    await rm(lockPathFor(abs), { force: true });
  });

  it("resolveSync refuses a stale decision with 409 and keeps the external text", async () => {
    const sync = new DocSyncEngine();
    const service = new CommentService({ defaultWorkdir: root });
    service.attachSync(sync);
    const disk = await readFile(join(root, "doc.md"), "utf8");
    const reviewed = sha256("something else");
    await expect(service.resolveSync(undefined, "doc.md", { content: "# Mine\n", baselineContent: "# Mine\n", remainingChunks: 0, expectedHash: reviewed })).rejects.toMatchObject({ status: 409 });
    expect(await readFile(join(root, "doc.md"), "utf8")).toBe(disk);
    const ok = await service.resolveSync(undefined, "doc.md", { content: "# Mine\n", baselineContent: "# Mine\n", remainingChunks: 0, expectedHash: sha256(disk) });
    expect(ok.hasExternalDiff).toBe(false);
    sync.dispose();
  });
});

describe("concurrent mutations · cross-process (stdio MCP)", () => {
  it("four MCP processes adding comments at once all land in the sidecar", async () => {
    execFileSync(process.execPath, [join(repo, "node_modules", "typescript", "bin", "tsc"), "-p", join(repo, "packages", "core", "tsconfig.build.json")], { cwd: repo, stdio: "ignore" });
    const children = Array.from({ length: 4 }, (_, i) => {
      const child = spawn(process.execPath, [join(repo, "bin", "dsh-doc-studio-mcp.mjs"), "--workdir", root], { stdio: ["pipe", "pipe", "ignore"] });
      const done = new Promise<void>((resolve, reject) => {
        let out = "";
        child.stdout.on("data", (chunk: Buffer) => {
          out += chunk.toString();
          if (out.includes('"id":3') && out.includes('"id":4')) resolve();
        });
        child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`mcp ${i} exited ${code}`))));
      });
      const send = (o: unknown) => child.stdin.write(`${JSON.stringify(o)}\n`);
      send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: `c${i}`, version: "0" } } });
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "comments_add", arguments: { file: "doc.md", quote: "paragraph", body: `from process ${i}` } } });
      send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "comments_list", arguments: { status: "all" } } });
      return { done, close: () => child.stdin.end() };
    });
    await Promise.all(children.map((c) => c.done));
    await new Promise((r) => setTimeout(r, 200));
    for (const c of children) c.close();
    const stored = JSON.parse(await readFile(join(root, ".ds-comments", "doc.md.json"), "utf8"));
    expect(stored.threads).toHaveLength(4);
    expect(new Set(stored.threads.map((t: { messages: { body: string }[] }) => t.messages[0]!.body)).size).toBe(4);
    await expect(readFile(lockPathFor(join(root, "doc.md")), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  }, 60_000);
});

describe("SSE replay never resurrects stale versions", () => {
  it("replays only events after lastEventId within the ring buffer and carries no thread payload", async () => {
    const sync = new DocSyncEngine({ bufferCapacity: 256 });
    for (let i = 0; i < 300; i++) sync.publishComments(root, "doc.md", i % 2 ? "mutation" : "sidecar");
    const replayed = sync.replay(root, 0);
    expect(replayed).toHaveLength(256);
    expect(replayed[0]!.seq).toBe(45);
    expect(replayed.at(-1)!.seq).toBe(300);
    expect(sync.replay(root, 299).map((e) => e.seq)).toEqual([300]);
    // Comments events are notifications only: clients re-fetch, so no stale thread list can be replayed.
    expect(replayed[0]).toMatchObject({ type: "comments", workdir: root, file: "doc.md", reason: "sidecar", seq: 45 });
    expect(Object.keys(replayed[0]!).sort()).toEqual(["file", "reason", "seq", "type", "workdir"]);
    sync.dispose();
  });
});

describe("sidecar write atomicity and self-contained comments events", () => {
  it("a concurrent reader only ever sees complete, valid sidecar files", async () => {
    const a = new CommentService({ defaultWorkdir: root });
    const b = new CommentService({ defaultWorkdir: root });
    const sidecar = join(root, ".ds-comments", "doc.md.json");
    await a.addThread({ file: "doc.md", quote: "Alpha paragraph", body: "first" });
    let reads = 0;
    let stop = false;
    const reader = (async () => {
      while (!stop) {
        try {
          const parsed = JSON.parse(await readFile(sidecar, "utf8")) as { version: number; threads: unknown[] };
          expect(parsed.version).toBe(1);
          expect(Array.isArray(parsed.threads)).toBe(true);
          reads++;
        } catch (error) {
          throw new Error(`partial sidecar read: ${(error as Error).message}`);
        }
        await new Promise((r) => setTimeout(r, 1));
      }
    })();
    await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 ? a : b).addThread({ file: "doc.md", quote: "paragraph", body: `t${i}` })));
    stop = true;
    await reader;
    expect(reads).toBeGreaterThan(5);
    expect(JSON.parse(await readFile(sidecar, "utf8")).threads).toHaveLength(41);
    const leftovers = (await import("node:fs/promises")).readdir(join(root, ".ds-comments"));
    expect((await leftovers).filter((f) => f.includes(".tmp"))).toEqual([]);
  });

  it("mutation and external sidecar events both carry re-anchored threads, storageMode and seq", async () => {
    const sync = new DocSyncEngine();
    const service = new CommentService({ defaultWorkdir: root });
    service.attachSync(sync);
    const seen: Array<Record<string, unknown>> = [];
    sync.subscribe((e) => { if (e.type === "comments") seen.push(e as unknown as Record<string, unknown>); });
    const { thread } = await service.addThread({ file: "doc.md", quote: "Beta paragraph", body: "q" });
    const mutation = seen.at(-1)!;
    expect(mutation).toMatchObject({ reason: "mutation", storageMode: "sidecar" });
    expect((mutation.threads as Array<{ id: string; resolvedRange?: unknown }>).find((t) => t.id === thread.id)!.resolvedRange).toBeDefined();
    expect(typeof mutation.seq).toBe("number");

    // External stdio MCP write of the sidecar → enriched event (not a bare notification).
    const before = seen.length;
    const raw = JSON.parse(await readFile(join(root, ".ds-comments", "doc.md.json"), "utf8"));
    raw.threads[0].messages.push({ id: "m_ext", author: "codex", role: "agent", body: "external", createdAt: new Date().toISOString() });
    await writeFile(join(root, ".ds-comments", "doc.md.json"), JSON.stringify(raw));
    const deadline = Date.now() + 3000;
    while (seen.length === before && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    const external = seen.at(-1)!;
    expect(external).toMatchObject({ reason: "sidecar", storageMode: "sidecar" });
    expect(JSON.stringify(external.threads)).toContain("external");
    expect((external.seq as number) > (mutation.seq as number)).toBe(true);
    expect(service.currentSeq()).toBeGreaterThanOrEqual(external.seq as number);
    sync.dispose();
  });
});
