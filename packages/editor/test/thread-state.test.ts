// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  isAgentHandledThread,
  normalizeWheelDeltaY,
  partitionThreads,
  visibleEditorThreads,
} from "../src/thread-state.js";
import type { CommentThread } from "../src/types.js";

function makeThread(overrides: Partial<CommentThread> & { id: string }): CommentThread {
  return {
    file: "paper.md",
    scope: "selection",
    status: "open",
    messages: [{ id: "m1", author: "user", role: "human", body: "改一下", createdAt: "2026-12-08T10:00:00Z" }],
    updatedAt: "2026-12-08T10:00:00Z",
    resolvedRange: { from: 10, to: 20, startLine: 2, endLine: 2 },
    ...overrides,
  };
}

describe("thread-state partitioning and Scheme A archive rules", () => {
  it("classifies AI-replied open threads accurately and re-opens to pending on human follow-up", () => {
    const pending = makeThread({ id: "t1" });
    const handled = makeThread({
      id: "t2",
      messages: [
        { id: "m1", author: "user", role: "human", body: "改得凝练些", createdAt: "2026-12-08T10:00:00Z" },
        { id: "m2", author: "codex", role: "agent", body: "已精简表述", createdAt: "2026-12-08T10:01:00Z" },
      ],
    });
    const followedUp = makeThread({
      id: "t3",
      messages: [
        { id: "m1", author: "user", role: "human", body: "改得凝练些", createdAt: "2026-12-08T10:00:00Z" },
        { id: "m2", author: "codex", role: "agent", body: "已精简表述", createdAt: "2026-12-08T10:01:00Z" },
        { id: "m3", author: "user", role: "human", body: "第一句还是太长", createdAt: "2026-12-08T10:02:00Z" },
      ],
    });
    const resolved = makeThread({
      id: "t4",
      status: "resolved",
      messages: [
        { id: "m1", author: "user", role: "human", body: "改一下", createdAt: "2026-12-08T10:00:00Z" },
        { id: "m2", author: "codex", role: "agent", body: "已改", createdAt: "2026-12-08T10:01:00Z" },
      ],
    });

    expect(isAgentHandledThread(pending)).toBe(false);
    expect(isAgentHandledThread(handled)).toBe(true);
    expect(isAgentHandledThread(followedUp)).toBe(false);
    expect(isAgentHandledThread(resolved)).toBe(false);
  });

  it("excludes resolved and AI-handled orphans from pending orphan warnings", () => {
    const pendingOrphan = makeThread({ id: "po", orphaned: true, resolvedRange: undefined });
    const handledOrphan = makeThread({
      id: "ho",
      orphaned: true,
      resolvedRange: undefined,
      messages: [
        { id: "m1", author: "user", role: "human", body: "重写这句", createdAt: "2026-12-08T10:00:00Z" },
        { id: "m2", author: "codex", role: "agent", body: "已按建议重写", createdAt: "2026-12-08T10:01:00Z" },
      ],
    });
    const resolvedOrphan = makeThread({ id: "ro", status: "resolved", orphaned: true, resolvedRange: undefined });
    const pendingNormal = makeThread({ id: "pn" });

    const part = partitionThreads([resolvedOrphan, handledOrphan, pendingOrphan, pendingNormal]);
    expect(part.pending.map((t) => t.id)).toEqual(["pn", "po"]);
    expect(part.aiHandled.map((t) => t.id)).toEqual(["ho"]);
    expect(part.archived.map((t) => t.id)).toEqual(["ro"]);
    expect(part.pendingOrphans.map((t) => t.id)).toEqual(["po"]);
  });

  it("hides archived and collapsed AI-handled threads from editor highlights unless expanded or active", () => {
    const pending = makeThread({ id: "p" });
    const handled = makeThread({
      id: "h",
      messages: [
        { id: "m1", author: "user", role: "human", body: "改", createdAt: "2026-12-08T10:00:00Z" },
        { id: "m2", author: "agent", role: "agent", body: "已改", createdAt: "2026-12-08T10:01:00Z" },
      ],
    });
    const archived = makeThread({ id: "a", status: "resolved" });
    const all = [pending, handled, archived];

    expect(visibleEditorThreads(all, { activeId: null, showAiHandled: false }).map((t) => t.id)).toEqual(["p"]);
    expect(visibleEditorThreads(all, { activeId: null, showAiHandled: true }).map((t) => t.id)).toEqual(["p", "h"]);
    expect(visibleEditorThreads(all, { activeId: "a", showAiHandled: false }).map((t) => t.id)).toEqual(["p", "a"]);
    expect(visibleEditorThreads(all, { activeId: "h", showAiHandled: false }).map((t) => t.id)).toEqual(["p", "h"]);
  });

  it("normalizes wheel deltaY across pixel, line, and page modes", () => {
    expect(normalizeWheelDeltaY(120, 0, 600)).toBe(120);
    expect(normalizeWheelDeltaY(3, 1, 600)).toBe(48);
    expect(normalizeWheelDeltaY(1, 2, 600)).toBe(600);
    expect(normalizeWheelDeltaY(-1, 2, 40)).toBe(-120);
  });
});
