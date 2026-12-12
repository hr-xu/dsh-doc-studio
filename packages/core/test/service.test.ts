import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CommentService, ServiceError, sha256 } from "../src/comments/service.js";
import { createCommentTools, assertFlatSchema, toDshTool, validateTools } from "../src/tools.js";

let root: string;
let outside: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ds-service-"));
  outside = await mkdtemp(join(tmpdir(), "ds-outside-"));
  await writeFile(join(root, "paper.md"), "# Paper\n\nThe quick brown fox jumps over the lazy dog.\n\n## Method\n\nWe train for 10 epochs.\n");
  await writeFile(join(root, "thesis.tex"), "\\documentclass{article}\n\\begin{document}\nThe loss $\\mathcal{L}$ is minimised.\n\\end{document}\n");
  await writeFile(join(root, "notes.txt"), "ignored\n");
  await writeFile(join(root, ".hidden.md"), "ignored\n");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

describe("CommentService · files and loading", () => {
  it("lists only .md/.tex files, skipping hidden and vendored entries", async () => {
    const service = new CommentService();
    const files = await service.listFiles(root);
    expect(files).toEqual(["paper.md", "thesis.tex"]);
  });

  it("loads a document with default sidecar storage and a SHA-256 baseline", async () => {
    const service = new CommentService({ defaultWorkdir: root });
    const doc = await service.loadDoc(undefined, "paper.md");
    expect(doc.storageMode).toBe("sidecar");
    expect(doc.threads).toEqual([]);
    expect(doc.baselineHash).toBe(sha256(doc.content));
    expect(doc.baselineHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects missing files with 404", async () => {
    const service = new CommentService({ defaultWorkdir: root });
    await expect(service.loadDoc(undefined, "missing.md")).rejects.toMatchObject({ status: 404 });
  });

  it("refuses parent traversal and symlink escapes", async () => {
    const service = new CommentService({ defaultWorkdir: root });
    await expect(service.loadDoc(undefined, "../outside.md")).rejects.toMatchObject({ status: 400, code: "DOC_STUDIO_PATH" });
    await expect(service.loadDoc(undefined, "/etc/passwd")).rejects.toMatchObject({ status: 400 });
    // An absolute path inside the workspace is accepted and normalised.
    const abs = await service.loadDoc(undefined, join(root, "paper.md"));
    expect(abs.file).toBe("paper.md");
    await writeFile(join(outside, "secret.md"), "secret\n");
    await symlink(join(outside, "secret.md"), join(root, "link.md"));
    await expect(service.loadDoc(undefined, "link.md")).rejects.toMatchObject({ code: "DOC_STUDIO_PATH" });
    // Nested real file resolves fine.
    await service.loadDoc(undefined, "./paper.md");
  });

  it("requires a workdir when none is configured", async () => {
    const service = new CommentService();
    await expect(service.loadDoc(undefined, "paper.md")).rejects.toMatchObject({ code: "WORKDIR_REQUIRED" });
  });
});

describe("CommentService · sidecar lifecycle", () => {
  it("add → list → reply → resolve → prune keeps the document bytes intact", async () => {
    const service = new CommentService({ defaultWorkdir: root });
    const before = await readFile(join(root, "paper.md"), "utf8");

    const added = await service.addThread({ file: "paper.md", quote: "quick brown fox", body: "tighten", author: "alice", role: "human" });
    expect(added.thread.status).toBe("open");
    expect(added.thread.anchor).toMatchObject({ exact: "quick brown fox", hintStartLine: 3 });
    expect(added.thread.resolvedRange).toMatchObject({ startLine: 3, endLine: 3 });
    expect(added.updatedDocText).toBeUndefined();

    const listed = await service.listThreads(undefined, "paper.md", { includeContext: true });
    expect(listed).toHaveLength(1);
    expect(listed[0]!.currentStartLine).toBe(3);
    expect(listed[0]!.context).toContain("lazy dog");

    const replied = await service.replyThread({ file: "paper.md", threadId: added.thread.id, body: "tightened", author: "codex" });
    expect(replied.thread.messages.map((m) => m.role)).toEqual(["human", "agent"]);
    expect(replied.thread.status).toBe("open");

    await service.resolveThread({ file: "paper.md", threadId: added.thread.id, resolutionNote: "lgtm" });
    expect(await service.listThreads(undefined, "paper.md", { status: "open" })).toHaveLength(0);
    // An agent reply reopens for review.
    await service.replyThread({ file: "paper.md", threadId: added.thread.id, body: "one more fix" });
    expect((await service.listThreads(undefined, "paper.md", { status: "open" }))[0]!.messages.at(-1)!.body).toBe("one more fix");

    const pruned = await service.pruneResolved(undefined, "paper.md");
    expect(pruned.removed).toBe(0);
    await service.resolveThread({ file: "paper.md", threadId: added.thread.id });
    const pruned2 = await service.pruneResolved(undefined, "paper.md");
    expect(pruned2.removed).toBe(1);
    expect(await readFile(join(root, "paper.md"), "utf8")).toBe(before);
  });

  it("re-anchors after an external edit and flags a deleted quote as orphaned", async () => {
    const service = new CommentService({ defaultWorkdir: root });
    const { thread } = await service.addThread({ file: "paper.md", quote: "We train for 10 epochs.", body: "why 10?" });
    // External agent inserts a paragraph above: line hint drifts but the exact quote still matches.
    await writeFile(join(root, "paper.md"), "# Paper\n\nIntro paragraph added by the agent.\n\nThe quick brown fox jumps.\n\n## Method\n\nWe train for 10 epochs.\n");
    const [moved] = await service.listThreads(undefined, "paper.md");
    expect(moved!.orphaned).toBe(false);
    expect(moved!.currentStartLine).toBe(9);

    // Now the sentence is rewritten by ~15%: approximate match still lands.
    await writeFile(join(root, "paper.md"), "# Paper\n\nIntro paragraph added by the agent.\n\nThe quick brown fox jumps.\n\n## Method\n\nWe trained for 10 epochs.\n");
    const [fuzzy] = await service.listThreads(undefined, "paper.md");
    expect(fuzzy!.id).toBe(thread.id);
    expect(fuzzy!.orphaned).toBe(false);

    // The whole paragraph is gone: orphaned, never dropped.
    await writeFile(join(root, "paper.md"), "# Paper\n\nSomething else.\n");
    const [orphan] = await service.listThreads(undefined, "paper.md");
    expect(orphan!.orphaned).toBe(true);
    // Parked at the hinted line, clamped to the (now shorter) document.
    expect(orphan!.currentStartLine).toBe(Math.min(thread.anchor!.hintStartLine!, 4));
  });

  it("saveDoc keeps threads and refreshes the baseline hash", async () => {
    const service = new CommentService({ defaultWorkdir: root });
    const { thread } = await service.addThread({ file: "paper.md", quote: "quick brown fox", body: "x" });
    const saved = await service.saveDoc(undefined, "paper.md", "# Paper\n\nNew body.\n");
    expect(saved.ok).toBe(true);
    expect(saved.baselineHash).toBe(sha256("# Paper\n\nNew body.\n"));
    const doc = await service.loadDoc(undefined, "paper.md");
    expect(doc.threads[0]!.id).toBe(thread.id);
    expect(doc.threads[0]!.orphaned).toBe(true);
  });

  it("rejects a quote that is not in the document and disambiguates with hintLine", async () => {
    const service = new CommentService({ defaultWorkdir: root });
    await writeFile(join(root, "dup.md"), "same line\n\nsame line\n");
    await expect(service.addThread({ file: "dup.md", quote: "nope", body: "x" })).rejects.toMatchObject({ code: "QUOTE_NOT_FOUND" });
    const a = await service.addThread({ file: "dup.md", quote: "same line", hintLine: 3, body: "second" });
    expect(a.thread.anchor!.hintStartLine).toBe(3);
    const fileScope = await service.addThread({ file: "dup.md", scope: "file", body: "overall note" });
    expect(fileScope.thread.anchor).toBeUndefined();
    expect(fileScope.thread.resolvedRange).toMatchObject({ from: 0, startLine: 1 });
  });
});

describe("CommentService · sidecar ↔ inline migration", () => {
  it("round-trips both directions with byte-exact restore", async () => {
    const service = new CommentService({ defaultWorkdir: root });
    const original = await readFile(join(root, "thesis.tex"), "utf8");
    const { thread } = await service.addThread({ file: "thesis.tex", quote: "$\\mathcal{L}$ is minimised", body: "British spelling?", author: "bob", role: "human" });
    expect(await service.loadDoc(undefined, "thesis.tex").then((d) => d.storageMode)).toBe("sidecar");

    const toInline = await service.setStorageMode(undefined, "thesis.tex", "inline");
    expect(toInline.storageMode).toBe("inline");
    expect(toInline.updatedDocText).toBeDefined();
    const inlineText = await readFile(join(root, "thesis.tex"), "utf8");
    expect(inlineText).toContain("% @ds-comment:start");
    expect(inlineText).toMatch(/% \[m_[a-z0-9_]+\|human\|/);
    // Sidecar removed, document loads as inline, thread still resolvable at the same sentence.
    expect(await service.loadDoc(undefined, "thesis.tex").then((d) => [d.storageMode, d.threads.length])).toEqual(["inline", 1]);
    const [t] = await service.listThreads(undefined, "thesis.tex");
    expect(t!.id).toBe(thread.id);
    expect(t!.orphaned).toBe(false);
    expect(t!.messages[0]!.author).toBe("bob");

    const back = await service.setStorageMode(undefined, "thesis.tex", "sidecar");
    expect(back.storageMode).toBe("sidecar");
    expect(await readFile(join(root, "thesis.tex"), "utf8")).toBe(original);
    expect(back.threads[0]!.id).toBe(thread.id);
  });

  it("inline mode rewrites the document on add and keeps LaTeX comment-only lines", async () => {
    const service = new CommentService({ defaultWorkdir: root });
    await service.setStorageMode(undefined, "thesis.tex", "inline");
    const added = await service.addThread({ file: "thesis.tex", quote: "is minimised", body: "use 'minimized'", role: "human" });
    expect(added.updatedDocText).toBeDefined();
    const text = await readFile(join(root, "thesis.tex"), "utf8");
    const lines = text.split("\n");
    const at = lines.findIndex((l) => l.includes("@ds-comment:start"));
    expect(lines[at + 3]).toBe("The loss $\\mathcal{L}$ is minimised.");
    for (const line of lines.slice(at, at + 3)) expect(line.startsWith("% ")).toBe(true);
    const doc = await service.loadDoc(undefined, "thesis.tex");
    expect(doc.threads[0]!.resolvedRange).toMatchObject({ startLine: at + 4, endLine: at + 4 });
  });
});

describe("CommentService · highlighter marks", () => {
  it("add → list → update → remove, stored in the sidecar next to the threads, document bytes intact", async () => {
    const service = new CommentService({ defaultWorkdir: root });
    const before = await readFile(join(root, "paper.md"), "utf8");
    const { mark, marks } = await service.setMark({ file: "paper.md", quote: "quick brown fox", kind: "keep", note: "this is the voice" });
    expect(mark).toMatchObject({ id: expect.stringMatching(/^k_/), kind: "keep", note: "this is the voice" });
    expect(mark.resolvedRange).toMatchObject({ startLine: 3, endLine: 3 });
    expect(marks).toHaveLength(1);

    // persisted with the threads in one sidecar file
    const sidecar = JSON.parse(await readFile(join(root, ".ds-comments", "paper.md.json"), "utf8"));
    expect(sidecar.marks[0]).toMatchObject({ id: mark.id, kind: "keep", note: "this is the voice" });
    expect(sidecar.marks[0].resolvedRange).toBeUndefined();

    // a thread-only write keeps the mark
    await service.addThread({ file: "paper.md", quote: "lazy dog", body: "a note" });
    expect((await service.loadDoc(undefined, "paper.md")).marks.map((m) => m.id)).toEqual([mark.id]);

    const listed = await service.listMarks(undefined, "paper.md");
    expect(listed[0]).toMatchObject({ id: mark.id, currentStartLine: 3, orphaned: false });

    const updated = await service.setMark({ file: "paper.md", id: mark.id, kind: "like", note: null });
    expect(updated.mark).toMatchObject({ kind: "like", createdAt: mark.createdAt });
    expect(updated.mark.note).toBeUndefined();
    // an update without `note` keeps the current note
    await service.setMark({ file: "paper.md", id: mark.id, note: "reasoned" });
    expect((await service.setMark({ file: "paper.md", id: mark.id, kind: "note" })).mark.note).toBe("reasoned");

    // the grouped tool view carries meaning + current lines
    const grouped = await service.groupedMarks(root, "paper.md");
    expect(grouped).toMatchObject({ total: 1, files: [{ file: "paper.md", marks: [{ kind: "note", note: "reasoned", currentStartLine: 3 }] }] });

    await expect(service.setMark({ file: "paper.md", quote: "lazy dog", kind: "sparkle" as never })).rejects.toMatchObject({ status: 400 });
    await expect(service.setMark({ file: "paper.md", quote: "not in the doc", kind: "keep" })).rejects.toMatchObject({ status: 400, code: "QUOTE_NOT_FOUND" });
    await expect(service.setMark({ file: "paper.md", kind: "keep" })).rejects.toMatchObject({ status: 400, code: "ANCHOR_REQUIRED" });
    await expect(service.setMark({ file: "paper.md", id: "k_missing", kind: "keep" })).rejects.toMatchObject({ status: 404 });

    const removed = await service.removeMark({ file: "paper.md", id: mark.id });
    expect(removed.marks).toEqual([]);
    expect(removed.removed.id).toBe(mark.id);
    await expect(service.removeMark({ file: "paper.md", id: mark.id })).rejects.toMatchObject({ status: 404 });
    expect(await readFile(join(root, "paper.md"), "utf8")).toBe(before);
  });

  it("follows an exact move and requires confirmation for a rewritten quote", async () => {
    const service = new CommentService({ defaultWorkdir: root });
    const { mark } = await service.setMark({ file: "paper.md", quote: "train for 10 epochs", kind: "keep" });
    const path = join(root, "paper.md");
    await writeFile(path, "# Paper\n\nIntro added.\n\nWe train for 10 epochs.\n");
    const moved = await service.loadDoc(undefined, "paper.md");
    expect(moved.marks[0]).toMatchObject({ orphaned: false, resolvedRange: { startLine: 5 } });

    await writeFile(path, "# Paper\n\nIntro added.\n\nWe train for 12 epochs.\n");
    const revised = await service.loadDoc(undefined, "paper.md");
    expect(revised.marks[0]).toMatchObject({ orphaned: true, candidate: { quote: "train for 12 epochs", range: { startLine: 5 } } });
    expect(revised.marks[0]?.resolvedRange).toBeUndefined();
    await expect(service.setMark({ file: "paper.md", id: mark.id, quote: "train for 12 epochs", expectedHash: moved.baselineHash })).rejects.toMatchObject({ status: 409 });
    const linked = await service.setMark({ file: "paper.md", id: mark.id, quote: "train for 12 epochs", expectedHash: revised.baselineHash });
    expect(linked.mark).toMatchObject({ id: mark.id, originalQuote: "train for 10 epochs", anchor: { exact: "train for 12 epochs" }, orphaned: false });
    await writeFile(path, "# Paper\n\nNothing left.\n");
    expect((await service.loadDoc(undefined, "paper.md")).marks[0]).toMatchObject({ id: mark.id, orphaned: true });
  });

  it("imports earlier marks once and leaves ambiguous repeats for confirmation", async () => {
    const service = new CommentService({ defaultWorkdir: root });
    const { mark } = await service.setMark({ file: "paper.md", quote: "quick brown fox", kind: "like", note: "Keep the rhythm" });
    const revised = "# New\n\nA quick brown fox.\nB quick brown fox.\n";
    await writeFile(join(root, "revised.md"), revised);
    expect((await service.loadDoc(undefined, "revised.md")).marks).toEqual([]);
    const imported = await service.importMarks(undefined, "revised.md", "paper.md");
    expect(imported).toMatchObject({ added: 1, marks: [{ id: mark.id, file: "revised.md", orphaned: true, candidate: { quote: "quick brown fox" }, note: "Keep the rhythm" }] });
    expect((await service.importMarks(undefined, "revised.md", "paper.md")).added).toBe(0);
    await service.removeMark({ file: "revised.md", id: mark.id });
    expect((await service.loadDoc(undefined, "paper.md")).marks).toHaveLength(1);
    expect(await readFile(join(root, "revised.md"), "utf8")).toBe(revised);
  });

  it("stays in the sidecar in inline storage mode without flipping the mode or touching the body", async () => {
    const service = new CommentService({ defaultWorkdir: root });
    const inline = await service.setStorageMode(undefined, "thesis.tex", "inline");
    expect(inline.storageMode).toBe("inline");
    const { mark } = await service.setMark({ file: "thesis.tex", quote: "is minimised", kind: "keep" });
    const doc = await service.loadDoc(undefined, "thesis.tex");
    expect(doc.storageMode).toBe("inline");
    expect(doc.marks.map((m) => m.id)).toEqual([mark.id]);
    expect(doc.content).toMatch(/is minimised/);
    expect(doc.content).not.toMatch(/@ds-comment:start/);
    // migrating back to sidecar keeps the mark and the threads
    const back = await service.setStorageMode(undefined, "thesis.tex", "sidecar");
    expect(back.marks.map((m) => m.id)).toEqual([mark.id]);
    await service.addThread({ file: "thesis.tex", quote: "is minimised", body: "check the derivation" });
    await service.setStorageMode(undefined, "thesis.tex", "inline");
    const reloaded = await service.loadDoc(undefined, "thesis.tex");
    expect(reloaded.storageMode).toBe("inline");
    expect(reloaded.marks.map((item) => item.id)).toEqual([mark.id]);
    expect(reloaded.threads).toHaveLength(1);
  });

  it("an old sidecar file without marks still loads", async () => {
    const service = new CommentService({ defaultWorkdir: root });
    await mkdir(join(root, ".ds-comments"), { recursive: true });
    await writeFile(join(root, ".ds-comments", "notes-md.json"), JSON.stringify({ version: 1, file: "paper.md", threads: [] }));
    await writeFile(join(root, ".ds-comments", "paper.md.json"), JSON.stringify({ version: 1, file: "paper.md", threads: [] }));
    expect((await service.loadDoc(undefined, "paper.md")).marks).toEqual([]);
  });
});

describe("tools", () => {
  it("four flat tools run the list → add → reply → resolve loop", async () => {
    const service = new CommentService({ defaultWorkdir: root });
    const tools = createCommentTools(service);
    validateTools(tools);
    expect(tools.map((t) => t.name)).toEqual(["comments_list", "marks_list", "comments_reply", "comments_resolve", "comments_add", "doc_history_list", "doc_history_read", "doc_history_edit_pairs"]);
    expect(() => assertFlatSchema({ type: "object", properties: { a: { anyOf: [] } } })).toThrow(/anyOf/);
    for (const tool of tools) expect(() => assertFlatSchema(toDshTool(tool).output.schema)).not.toThrow();

    const by = (name: string) => tools.find((t) => t.name === name);
    const list = by("comments_list"), reply = by("comments_reply"), resolve = by("comments_resolve"), add = by("comments_add");
    await add!.execute({ file: "paper.md", quote: "quick brown fox", body: "typo?", author: "codex" });
    const listed = (await list!.execute({ includeContext: true })) as { files: Array<{ threads: Array<Record<string, unknown>> }>; total: number };
    expect(listed.total).toBe(1);
    expect(listed.files[0]!.threads[0]).toMatchObject({ status: "open", orphaned: false, currentStartLine: 3, exact: "quick brown fox" });
    expect(listed.files[0]!.threads[0]!.context).toContain("lazy dog");
    const id = listed.files[0]!.threads[0]!.threadId as string;
    const replied = (await reply!.execute({ file: "paper.md", threadId: id, body: "fixed" })) as { thread: { status: string } };
    expect(replied.thread.status).toBe("open");
    const resolved = (await resolve!.execute({ file: "paper.md", threadId: id, resolutionNote: "ok" })) as { thread: { status: string } };
    expect(resolved.thread.status).toBe("resolved");
    await expect(list!.execute({ file: "missing.md" })).rejects.toMatchObject({ status: 404 });
    await expect(reply!.execute({ file: "paper.md", threadId: "nope", body: "x" })).rejects.toMatchObject({ status: 404 });
    await expect(add!.execute({ file: "paper.md" })).rejects.toThrow(/invalid arguments/);
  });
});

describe("CommentService · edit / delete / restore", () => {
  const setup = async (mode: "sidecar" | "inline") => {
    const service = new CommentService({ defaultWorkdir: root });
    if (mode === "inline") await service.setStorageMode(undefined, "thesis.tex", "inline");
    const { thread } = await service.addThread({ file: "thesis.tex", quote: "is minimised", body: "first note", author: "alice", role: "human" });
    const reply = await service.replyThread({ file: "thesis.tex", threadId: thread.id, body: "agent reply", author: "codex" });
    return { service, thread: reply.thread };
  };

  for (const mode of ["sidecar", "inline"] as const) {
    it(`(${mode}) edits a message and keeps the edit on disk`, async () => {
      const { service, thread } = await setup(mode);
      const human = thread.messages[0]!;
      const edited = await service.editMessage({ file: "thesis.tex", threadId: thread.id, messageId: human.id, body: "first note (edited)" });
      expect(edited.thread.messages[0]).toMatchObject({ body: "first note (edited)", editedAt: expect.any(String) });
      expect(edited.thread.messages[1]!.body).toBe("agent reply");
      const reloaded = await service.loadDoc(undefined, "thesis.tex");
      expect(reloaded.threads[0]!.messages[0]!.body).toBe("first note (edited)");
      if (mode === "inline") expect(reloaded.threads[0]!.messages[0]!.editedAt).toBeDefined();
      await expect(service.editMessage({ file: "thesis.tex", threadId: thread.id, messageId: human.id, body: "   " })).rejects.toMatchObject({ status: 400 });
      await expect(service.editMessage({ file: "thesis.tex", threadId: thread.id, messageId: "m_nope", body: "x" })).rejects.toMatchObject({ status: 404, code: "MESSAGE_NOT_FOUND" });
    });

    it(`(${mode}) deletes one message, then the last one removes the thread; restore brings it back`, async () => {
      const { service, thread } = await setup(mode);
      const first = await service.deleteMessage({ file: "thesis.tex", threadId: thread.id, messageId: thread.messages[1]!.id });
      expect(first.removedThread).toBeNull();
      expect(first.thread!.messages).toHaveLength(1);
      const second = await service.deleteMessage({ file: "thesis.tex", threadId: thread.id, messageId: thread.messages[0]!.id });
      expect(second.thread).toBeNull();
      expect(second.removedThread!.id).toBe(thread.id);
      expect(await service.listThreads(undefined, "thesis.tex", { status: "all" })).toHaveLength(0);
      // Undo with the returned snapshot; the anchor is re-resolved against the current text.
      const restored = await service.restoreThread({ file: "thesis.tex", thread: second.removedThread! });
      expect(restored.thread.messages[0]!.body).toBe("first note");
      expect(restored.thread.orphaned).toBe(false);
      await expect(service.restoreThread({ file: "thesis.tex", thread: second.removedThread! })).rejects.toMatchObject({ status: 409 });
    });

    it(`(${mode}) deletes a whole thread and restores it byte-identically`, async () => {
      const { service, thread } = await setup(mode);
      const before = await readFile(join(root, "thesis.tex"), "utf8");
      const deleted = await service.deleteThread({ file: "thesis.tex", threadId: thread.id });
      expect(deleted.removed.messages.map((m) => m.body)).toEqual(["first note", "agent reply"]);
      expect(deleted.threads).toHaveLength(0);
      const withoutThread = await readFile(join(root, "thesis.tex"), "utf8");
      if (mode === "inline") expect(withoutThread).not.toContain("@ds-comment:start");
      await service.restoreThread({ file: "thesis.tex", thread: deleted.removed });
      const after = await readFile(join(root, "thesis.tex"), "utf8");
      if (mode === "inline") expect(after).toBe(before);
      expect((await service.listThreads(undefined, "thesis.tex"))[0]!.id).toBe(thread.id);
    });
  }

  it("old sidecar data without editedAt loads and can be edited", async () => {
    await mkdir(join(root, ".ds-comments"), { recursive: true });
    await writeFile(join(root, ".ds-comments", "paper.md.json"), JSON.stringify({ version: 1, file: "paper.md", threads: [
      { id: "c_old", file: "paper.md", scope: "selection", status: "open", updatedAt: "2026-01-01T00:00:00.000Z", anchor: { exact: "Second paragraph", prefix: "", suffix: "" },
        messages: [{ id: "m_old", author: "user", role: "human", body: "legacy", createdAt: "2026-01-01T00:00:00.000Z" }] },
    ] }));
    const service = new CommentService({ defaultWorkdir: root });
    const edited = await service.editMessage({ file: "paper.md", threadId: "c_old", messageId: "m_old", body: "legacy (edited)" });
    expect(edited.thread.messages[0]).toMatchObject({ body: "legacy (edited)", editedAt: expect.any(String) });
  });
});

describe("CommentService · version-checked writes", () => {
  it("applyRevision applies edits onto the reviewed base and refreshes the baseline", async () => {
    const service = new CommentService({ defaultWorkdir: root });
    const base = await readFile(join(root, "paper.md"), "utf8");
    const a = base.indexOf("quick brown fox");
    const b = base.indexOf("We train for 10 epochs.");
    const result = await service.applyRevision({ file: "paper.md", baseHash: sha256(base), edits: [
      { from: a, to: a + "quick brown fox".length, insert: "swift fox" },
      { from: b, to: b + "We train for 10 epochs.".length, insert: "We trained for twelve epochs." },
    ] });
    expect(result.baselineHash).toBe(sha256(result.content));
    expect(await readFile(join(root, "paper.md"), "utf8")).toBe(result.content);
    expect(result.content).toContain("swift fox");
    expect(result.content).toContain("twelve epochs");
    expect(result.content).not.toContain("quick brown fox");
  });

  it("applyRevision refuses a stale base with 409 + current content, and bad edit lists with 400", async () => {
    const service = new CommentService({ defaultWorkdir: root });
    const base = await readFile(join(root, "paper.md"), "utf8");
    await writeFile(join(root, "paper.md"), base.replace("## Method", "## Methods"));
    await expect(service.applyRevision({ file: "paper.md", baseHash: sha256(base), edits: [{ from: 0, to: 1, insert: "x" }] })).rejects.toMatchObject({
      status: 409,
      code: "VERSION_CONFLICT",
      details: { currentContent: expect.stringContaining("## Methods") },
    });
    await expect(service.applyRevision({ file: "paper.md", baseHash: sha256(base), edits: [] })).rejects.toMatchObject({ status: 400 });
    await expect(service.applyRevision({ file: "paper.md", baseHash: sha256(await readFile(join(root, "paper.md"), "utf8")), edits: [{ from: 5, to: 2, insert: "x" }] })).rejects.toMatchObject({ status: 400 });
    await expect(service.applyRevision({ file: "paper.md", baseHash: sha256(await readFile(join(root, "paper.md"), "utf8")), edits: [{ from: 0, to: 10, insert: "x" }, { from: 5, to: 12, insert: "y" }] })).rejects.toMatchObject({ status: 400 });
  });

  it("saveDoc with expectedHash refuses to overwrite an external edit", async () => {
    const service = new CommentService({ defaultWorkdir: root });
    const base = await readFile(join(root, "paper.md"), "utf8");
    await writeFile(join(root, "paper.md"), base + "\nexternal\n");
    await expect(service.saveDoc(undefined, "paper.md", "# Mine\n", { expectedHash: sha256(base) })).rejects.toMatchObject({ status: 409, code: "VERSION_CONFLICT" });
    expect(await readFile(join(root, "paper.md"), "utf8")).toBe(base + "\nexternal\n");
    const ok = await service.saveDoc(undefined, "paper.md", "# Mine\n", { expectedHash: sha256(base + "\nexternal\n") });
    expect(ok.content).toBe("# Mine\n");
  });
});

