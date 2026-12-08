// @vitest-environment node
import { describe, expect, it } from "vitest";
import { createMockAdapter, SAMPLE_MD_PATH, SAMPLE_MD, type StudioEvent } from "../src/index.js";

describe("mock adapter mirrors the Host sync semantics", () => {
  it("emits a `sync` event with hasExternalDiff after an external rewrite", async () => {
    const adapter = createMockAdapter(undefined, 0);
    const events: StudioEvent[] = [];
    adapter.subscribeEvents("w", (e) => events.push(e));
    await adapter.openDoc("w", SAMPLE_MD_PATH);
    adapter.simulateExternalChange(SAMPLE_MD_PATH, (d) => d.replace("实验表明", "我们在三个数据集上复现后发现"));
    const sync = events.find((e) => e.type === "sync");
    expect(sync?.type).toBe("sync");
    if (sync?.type !== "sync") return;
    expect(sync.state.hasExternalDiff).toBe(true);
    expect(sync.state.baselineText).toBe(SAMPLE_MD);
    expect(sync.state.diskText).toContain("我们在三个数据集上复现后发现");
    expect(sync.state.hasConflict).toBeFalsy();
    // watchSync agrees
    const s = await adapter.watchSync({ workdir: "w", file: SAMPLE_MD_PATH, editorDirty: false });
    expect(s.hasExternalDiff).toBe(true);
  });

  it("flags a conflict (and keeps the human draft) when a dirty draft collides with the disk change", async () => {
    const adapter = createMockAdapter(undefined, 0);
    await adapter.openDoc("w", SAMPLE_MD_PATH);
    adapter.simulateExternalChange(SAMPLE_MD_PATH, (d) => d.replace("实验表明", "我们在三个数据集上复现后发现"));
    const draft = SAMPLE_MD.replace("实验表明", "初步实验表明");
    const s = await adapter.watchSync({ workdir: "w", file: SAMPLE_MD_PATH, editorDirty: true, localDraftText: draft });
    expect(s.hasConflict).toBe(true);
    expect(s.conflictCount).toBe(1);
    // a different paragraph: clean 3-way merge
    const draft2 = SAMPLE_MD.replace("## 4. 开放问题", "## 4. 开放问题与展望");
    const s2 = await adapter.watchSync({ workdir: "w", file: SAMPLE_MD_PATH, editorDirty: true, localDraftText: draft2 });
    expect(s2.hasConflict).toBe(false);
    expect(s2.mergedText).toContain("我们在三个数据集上复现后发现");
    expect(s2.mergedText).toContain("## 4. 开放问题与展望");
  });

  it("Reject writes the human text back to disk and clears the diff when no chunks remain", async () => {
    const adapter = createMockAdapter(undefined, 0);
    const events: StudioEvent[] = [];
    adapter.subscribeEvents("w", (e) => events.push(e));
    await adapter.openDoc("w", SAMPLE_MD_PATH);
    adapter.simulateExternalChange(SAMPLE_MD_PATH, (d) => d.replace("实验表明", "我们在三个数据集上复现后发现"));
    const res = await adapter.resolveSync({ workdir: "w", file: SAMPLE_MD_PATH, content: SAMPLE_MD, baselineContent: SAMPLE_MD, remainingChunks: 0 });
    expect(res.hasExternalDiff).toBe(false);
    expect(res.diskHash).toBe(res.baselineHash);
    expect(adapter.store.docs.get(SAMPLE_MD_PATH)!.content).toBe(SAMPLE_MD);
    expect(events.at(-1)).toMatchObject({ type: "sync", state: { hasExternalDiff: false } });
  });

  it("agent replies are broadcast as `comments` events and the stream rotates", async () => {
    const adapter = createMockAdapter(undefined, 0);
    adapter.setRotateMs(5);
    const events: StudioEvent[] = [];
    const stop = adapter.subscribeEvents("w", (e) => events.push(e));
    const thread = await adapter.addComment({ workdir: "w", file: SAMPLE_MD_PATH, scope: "file", body: "note" });
    await adapter.replyComment({ workdir: "w", file: SAMPLE_MD_PATH, threadId: thread.thread.id, body: "done", author: "codex", role: "agent" });
    await new Promise((r) => setTimeout(r, 30));
    stop();
    const comments = events.filter((e) => e.type === "comments");
    expect(comments.length).toBeGreaterThanOrEqual(2);
    expect(comments.at(-1)).toMatchObject({ type: "comments", file: SAMPLE_MD_PATH });
    if (comments.at(-1)?.type !== "comments") throw new Error("unreachable");
    expect(comments.at(-1).threads.find((t) => t.id === thread.thread.id)!.messages.at(-1)).toMatchObject({ author: "codex", role: "agent" });
    expect(events.some((e) => e.type === "rotate")).toBe(true);
  });
});
