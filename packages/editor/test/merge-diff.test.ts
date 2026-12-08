// @vitest-environment node
import { describe, expect, it } from "vitest";
import { Compartment, EditorState, type Transaction, type StateCommand } from "@codemirror/state";
import { getChunks, getOriginalDoc, unifiedMergeView, type Extension } from "@codemirror/merge";
import { MergeDiffController, acceptAllChunks, rejectAllChunks, remainingChunks, nextDiffChunk, prevDiffChunk, type ResolveProgress } from "../src/extensions/merge-diff.js";
import { fuzzyResolve, resolveAnchor } from "../src/anchor.js";
import { parseSseFrames, subscribeSse } from "../src/sse.js";
import { merge3 } from "../src/merge3.js";

/**
 * Duck-typed EditorView over a bare EditorState (no DOM needed): every CM6
 * helper we use only touches `view.state` and `view.dispatch`.
 */
class FakeView {
  state: EditorState;
  /** Transactions dispatched since the last `flush()` (what EditorView would deliver as one update). */
  private pending: Transaction[] = [];
  constructor(
    doc: string,
    extensions: Extension,
  ) {
    this.state = EditorState.create({ doc, extensions });
  }
  // CM6 StateCommands destructure `{ state, dispatch }` off the view, so bind explicitly.
  dispatch = (spec: Parameters<EditorState["update"]>[0]): void => {
    const tr = this.state.update(spec);
    if (tr.docChanged || tr.effects.length > 0 || tr.selection) this.pending.push(tr);
    this.state = tr.state;
  }
  run(command: StateCommand): boolean {
    return command(this as never);
  }
  /** Deliver collected transactions like `EditorView.updateListener` would. */
  flush(controller: MergeDiffController): void {
    const transactions = this.pending.splice(0);
    controller.handleUpdate({ state: this.state, transactions, docChanged: transactions.some((t) => t.docChanged) } as never);
  }
}

const BASE = "intro\nalpha\nbeta\ngamma\noutro\n";
const DISK = "intro\nALPHA\nbeta\ngamma!\noutro\n";

function harness(doc = DISK, original = BASE) {
  const compartment = new Compartment();
  const view = new FakeView(doc, [compartment.of([])]);
  const progress: ResolveProgress[] = [];
  const controller = new MergeDiffController(view as never, compartment, { onProgress: (p) => progress.push(p) });
  controller.enter(original);
  view.flush(controller);
  return { view, controller, progress };
}

describe("merge-diff controller (unifiedMergeView on a Compartment)", () => {
  it("mounts with the approved baseline as original and counts chunks", () => {
    const { view, controller } = harness();
    expect(controller.isActive).toBe(true);
    expect(getOriginalDoc(view.state).toString()).toBe(BASE);
    expect(remainingChunks(view.state)).toBe(2);
    expect(controller.remaining).toBe(2);
  });

  it("per-chunk Reject reverts the doc to the baseline and reports progress", () => {
    const { view, controller, progress } = harness();
    // cursor on line 2 ("ALPHA") → first chunk
    view.dispatch({ selection: { anchor: 6 } });
    expect(controller.reject()).toBe(true);
    expect(view.state.doc.toString()).toBe("intro\nalpha\nbeta\ngamma!\noutro\n");
    expect(controller.remaining).toBe(1);
    view.flush(controller);
    expect(progress).toHaveLength(1);
    expect(progress[0]).toMatchObject({ kind: "reject", remainingChunks: 1, baselineContent: BASE });
    expect(progress[0]!.content).toBe("intro\nalpha\nbeta\ngamma!\noutro\n");
  });

  it("per-chunk Accept moves the baseline toward the doc", () => {
    const { view, controller, progress } = harness();
    view.dispatch({ selection: { anchor: 6 } });
    expect(controller.accept()).toBe(true);
    view.flush(controller);
    expect(progress[0]!.kind).toBe("accept");
    expect(getOriginalDoc(view.state).toString()).toContain("ALPHA");
    expect(controller.remaining).toBe(1);
  });

  it("Reject All restores the baseline byte-for-byte and leaves review mode", () => {
    const { view, controller, progress } = harness();
    controller.rejectAll();
    expect(view.state.doc.toString()).toBe(BASE);
    expect(progress.at(-1)).toMatchObject({ kind: "reject-all", remainingChunks: 0, content: BASE, baselineContent: BASE });
    expect(controller.isActive).toBe(false);
    expect(remainingChunks(view.state)).toBe(0);
  });

  it("Accept All adopts the disk text as baseline and leaves review mode", () => {
    const { view, controller, progress } = harness();
    controller.acceptAll();
    expect(view.state.doc.toString()).toBe(DISK);
    expect(progress.at(-1)).toMatchObject({ kind: "accept-all", remainingChunks: 0, content: DISK, baselineContent: DISK });
    expect(controller.isActive).toBe(false);
    expect(controller.originalText).toBe(DISK);
  });

  it("hunks are navigable and collapse can be toggled without leaving review", () => {
    const { view, controller } = harness();
    expect(nextDiffChunk(view as never)).toBe(true);
    const first = view.state.selection.main.head;
    expect(nextDiffChunk(view as never)).toBe(true);
    expect(view.state.selection.main.head).toBeGreaterThan(first);
    expect(prevDiffChunk(view as never)).toBe(true);
    expect(view.state.selection.main.head).toBe(first);
    controller.setCollapse(false);
    controller.setCollapse(true);
    expect(controller.isActive).toBe(true);
  });

  it("plain helpers also close the loop (accept → 0 chunks)", () => {
    const view = new FakeView(DISK, [unifiedMergeView({ original: BASE })]);
    expect(remainingChunks(view.state)).toBe(2);
    acceptAllChunks(view as never);
    expect(remainingChunks(view.state)).toBe(0);
    rejectAllChunks(view as never);
    expect(view.state.doc.toString()).toBe(DISK);
  });
});

describe("L2 fuzzy re-anchoring (approx-string-match)", () => {
  it("re-anchors a thread after the agent polished ~10% of the quoted sentence", () => {
    const doc0 = "前文上下文在这里。\n我们提出一种基于检索增强生成的方法，用于缓解大语言模型的幻觉与知识陈旧问题。\n后文上下文在这里。\n";
    const { anchor } = (() => {
      const from = doc0.indexOf("我们提出");
      const to = doc0.indexOf("问题。") + 3;
      return { anchor: { exact: doc0.slice(from, to), prefix: doc0.slice(from - 8, from), suffix: doc0.slice(to, to + 8), hintStartOffset: from, hintStartLine: 2 } };
    })();
    // ~10% of the 38-char sentence edited (缓解→减轻, 语言 dropped) — L1 exact fails, L2 must hit
    const doc1 = doc0.replace("用于缓解大语言模型的幻觉", "用于减轻大模型的幻觉");
    expect(doc0.slice(0)).not.toBe(doc1);
    // exact L1 fails, L2 must land on the rewritten sentence
    const r = fuzzyResolve(doc1, anchor);
    expect(r).toBeDefined();
    expect(doc1.slice(r!.from, r!.to).startsWith("我们提出")).toBe(true);
    expect(doc1.slice(r!.from, r!.to).endsWith("问题。")).toBe(true);
    expect(r!.startLine).toBe(2);
    expect(resolveAnchor(doc1, anchor)).toEqual(r);
  });

  it("gives up (orphan) when the fragment was rewritten beyond tolerance", () => {
    const anchor = { exact: "This is a fairly long quoted sentence about retrieval.", prefix: "", suffix: "", hintStartOffset: 0 };
    expect(fuzzyResolve("Something completely unrelated and different altogether.", anchor)).toBeUndefined();
  });
});

describe("merge3 (line-based diff3 semantics)", () => {
  it("merges edits to different paragraphs without conflict", () => {
    const base = "p1\np2\np3\np4\n";
    const r = merge3(base, "P1\np2\np3\np4\n", "p1\np2\np3\nP4\n");
    expect(r).toMatchObject({ hasConflict: false, conflictCount: 0 });
    expect(r.merged).toBe("P1\np2\np3\nP4\n");
  });
  it("flags a conflict when both sides touch the same line", () => {
    const base = "p1\np2\np3\n";
    const r = merge3(base, "p1\nLOCAL\np3\n", "p1\nDISK\np3\n");
    expect(r.hasConflict).toBe(true);
    expect(r.conflictCount).toBe(1);
    // human text is never dropped from the merged output
    expect(r.merged).not.toBe(base);
  });
});

describe("SSE frame parsing + rotate reconnect", () => {
  it("parses multi-line, crlf and partial frames incrementally", () => {
    const { frames, rest } = parseSseFrames("id: 7\nevent: sync\ndata: {\"a\":1}\n\ndata: line1\ndata: line2\n\r\n: comment\n\nevent: rotate\n\nid: 9\nevent: sy");
    expect(frames.map((f) => [f.id, f.event, f.data])).toEqual([
      ["7", "sync", '{"a":1}'],
      [undefined, "message", "line1\nline2"],
      [undefined, "rotate", ""],
    ]);
    expect(rest).toBe("id: 9\nevent: sy");
  });

  it("reconnects 150ms after `rotate` carrying lastEventId, and aborts cleanly", async () => {
    const urls: string[] = [];
    const frames: string[] = [];
    let calls = 0;
    const fetchImpl: typeof fetch = (async (input: RequestInfo | URL) => {
      const href = String(input);
      urls.push(href);
      calls += 1;
      const body = calls <= 2 ? `id: ${calls}\nevent: sync\ndata: {"seq":${calls}}\n\nevent: rotate\n\n` : `id: 3\nevent: comments\ndata: {"file":"a.md"}\n\n`;
      const bytes = new TextEncoder().encode(body);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.subarray(0, 9));
          controller.enqueue(bytes.subarray(9));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    const ac = new AbortController();
    const seen: string[] = [];
    const done = subscribeSse("http://h/api/doc-studio/events?workdir=w", {
      signal: ac.signal,
      fetchImpl,
      rotateDelayMs: 150,
      onFrame: (f) => {
        seen.push(`${f.event}:${f.id ?? ""}`);
        if (f.event === "comments") ac.abort();
      },
    });
    const started = Date.now();
    await done;
    expect(Date.now() - started).toBeGreaterThanOrEqual(300); // two rotate gaps
    expect(seen).toEqual(["sync:1", "rotate:", "sync:2", "rotate:", "comments:3"]);
    expect(urls).toHaveLength(3);
    expect(urls[0]).toContain("lastEventId=");
    expect(urls[1]).toContain("lastEventId=1");
    expect(urls[2]).toContain("lastEventId=2");
    void frames;
  });

  it("backs off exponentially on network errors", async () => {
    let calls = 0;
    const fetchImpl = (() => {
      calls += 1;
      if (calls <= 2) return Promise.reject(new Error("boom"));
      return Promise.resolve(new Response("event: comments\ndata: {}\n\n", { status: 200 }));
    }) as unknown as typeof fetch;
    const ac = new AbortController();
    const errors: number[] = [];
    const done = subscribeSse("http://h/api/doc-studio/events", {
      signal: ac.signal,
      fetchImpl,
      backoffBaseMs: 100,
      onFrame: (f) => f.event === "comments" && ac.abort(),
      onError: (_e, attempt) => errors.push(attempt),
    });
    const started = Date.now();
    await done;
    expect(errors).toEqual([1, 2]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(300); // 100 + 200
  });
});
