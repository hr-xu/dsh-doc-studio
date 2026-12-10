// @vitest-environment node
import { describe, expect, it } from "vitest";
import { Compartment, EditorState, Transaction, type Extension, type TransactionSpec } from "@codemirror/state";
import { MergeDiffController, remainingChunks } from "../src/extensions/merge-diff.js";
import { CMD_K_USER_EVENT, InlineEditSession, contextWindows, type InlineEditSessionSnapshot } from "../src/extensions/cmd-k.js";
import type { DocStudioAdapter, InlineEditInput } from "../src/types.js";

/** Minimal EditorView stand-in: dispatch through a real EditorState and feed the merge controller like the real updateListener. */
class FakeView {
  state: EditorState;
  changes = 0;
  changeSpans: Array<{ from: number; to: number }> = [];
  scrollDOM = { scrollTop: 420 };
  controller: MergeDiffController | null = null;
  constructor(doc: string, extensions: Extension) {
    this.state = EditorState.create({ doc, extensions });
  }
  dispatch = (spec: TransactionSpec): void => {
    const tr = this.state.update(spec);
    this.state = tr.state;
    if (tr.docChanged) {
      this.changes += 1;
      tr.changes.iterChangedRanges((fromA, toA) => {
        this.changeSpans.push({ from: fromA, to: toA });
      });
    }
    this.controller?.handleUpdate({ state: this.state, transactions: [tr], docChanged: tr.docChanged } as never);
  };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const DOC = Array.from({ length: 80 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
const SEL_FROM = DOC.indexOf("line 41");
const SEL_TO = SEL_FROM + "line 41".length;

function harness(
  stream: (input: InlineEditInput, callbacks: { onDelta(text: string): void; onThinking?(): void }, signal: AbortSignal) => Promise<void>,
  deps: Partial<import("../src/extensions/cmd-k.js").InlineEditSessionDeps> = {},
) {
  const compartment = new Compartment();
  const view = new FakeView(DOC, [compartment.of([])]);
  const progress: string[] = [];
  const controller = new MergeDiffController(view as never, compartment, { onProgress: (p) => progress.push(p.kind) });
  view.controller = controller;
  let locked = false;
  const saved: string[] = [];
  const snaps: InlineEditSessionSnapshot[] = [];
  let abortedSignal: AbortSignal | null = null;
  const adapter = {
    streamInlineEdit: async (input: InlineEditInput, cb: { onDelta(text: string): void; onThinking?(): void }, signal: AbortSignal) => {
      abortedSignal = signal;
      await stream(input, cb, signal);
    },
    saveDoc: async (_w: string, _f: string, content: string) => {
      saved.push(content);
      return { ok: true as const, baselineHash: "h" };
    },
  } as unknown as DocStudioAdapter;
  const session = new InlineEditSession({
    view: () => view as never,
    mergeDiff: () => controller,
    adapter: () => adapter,
    setLocked: (v) => {
      locked = v;
    },
    onChange: (s) => snaps.push(s),
    ...deps,
  });
  const request = { mode: "edit" as const, instruction: "更学术", from: SEL_FROM, to: SEL_TO, file: "a.md", workdir: "w", fileKind: "md" as const };
  return { view, controller, session, request, saved, snaps, progress, getLocked: () => locked, signal: () => abortedSignal };
}

/** Stream `text` in `chunk`-sized pieces every `every` ms; honours abort. */
async function streamText(text: string, chunk: number, every: number, cb: { onDelta(text: string): void }, signal: AbortSignal) {
  for (let i = 0; i < text.length; i += chunk) {
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    await sleep(every);
    cb.onDelta(text.slice(i, i + chunk));
  }
}

describe("Cmd+K context windows", () => {
  it("captures up to 30 whole lines before/after the selection, never the selection itself", () => {
    const { prefixContext, suffixContext } = contextWindows(DOC, SEL_FROM, SEL_TO);
    expect(prefixContext.match(/\n/g)?.length).toBe(30);
    expect(prefixContext.startsWith("line 11\n")).toBe(true);
    expect(prefixContext.endsWith("line 40\n")).toBe(true);
    expect(prefixContext).toBe(DOC.slice(DOC.indexOf("line 11"), SEL_FROM));
    expect(suffixContext.startsWith("\n")).toBe(true);
    expect(suffixContext.match(/\n/g)?.length).toBe(31); // leading break + 30 whole lines
    expect(suffixContext.trimEnd().endsWith("line 71")).toBe(true);
    expect(prefixContext).not.toContain("line 41");
    expect(suffixContext).not.toContain("line 41");
    // near the document start the window is simply shorter
    const head = contextWindows(DOC, 0, 3);
    expect(head.prefixContext).toBe("");
    expect(head.suffixContext.match(/\n/g)?.length).toBe(31);
  });
});

describe("Cmd+K Edit: streamed into unifiedMergeView", () => {
  it("writes only prefix + buffer + suffix (bytes outside the selection untouched) and throttles to ~60ms", async () => {
    const replacement = "这是一个被模型精修过的句子，保留 $x^2$ 公式与引用。";
    const h = harness((input, cb, signal) => streamText(replacement, 2, 10, cb, signal));
    await h.session.start(h.request);
    expect(h.snaps.at(-1)?.phase).toBe("done");
    const doc = h.view.state.doc.toString();
    expect(doc).toBe(DOC.slice(0, SEL_FROM) + replacement + DOC.slice(SEL_TO));
    expect(doc.startsWith(DOC.slice(0, SEL_FROM))).toBe(true);
    expect(doc.endsWith(DOC.slice(SEL_TO))).toBe(true);
    // 2-char chunks × 10ms ≈ 150ms → with a 60ms throttle far fewer doc writes than deltas
    expect(h.view.changes).toBeLessThan(Math.ceil(replacement.length / 2));
    expect(h.view.changes).toBeGreaterThanOrEqual(2);
    // red/green review is live against the locked original
    expect(h.controller.isActive).toBe(true);
    expect(remainingChunks(h.view.state)).toBe(1);
    expect(h.getLocked()).toBe(true);
    // Cmd+Enter: persisted, Diff unmounted, unlocked, zero chunks
    await h.session.confirm();
    expect(h.saved).toEqual([doc]);
    expect(h.controller.isActive).toBe(false);
    expect(h.getLocked()).toBe(false);
    expect(h.view.state.doc.toString()).toBe(doc);
  });

  it("Esc mid-stream aborts the request and rolls the document back byte-for-byte", async () => {
    const h = harness((input, cb, signal) => streamText("x".repeat(60), 3, 10, cb, signal));
    const running = h.session.start(h.request);
    await sleep(90); // a few deltas have landed
    expect(h.view.state.doc.toString()).not.toBe(DOC);
    expect(h.controller.isActive).toBe(true);
    await h.session.abort();
    await running;
    expect(h.signal()?.aborted).toBe(true);
    expect(h.view.state.doc.toString()).toBe(DOC);
    expect(h.controller.isActive).toBe(false);
    expect(h.getLocked()).toBe(false);
    expect(h.snaps.at(-1)?.phase).toBe("aborted");
    expect(h.saved).toEqual([]);
  });

  it("session dispatches carry their own userEvent, so streaming never counts as Accept/Reject", async () => {
    const h = harness((_i, cb, signal) => streamText("replacement text", 4, 5, cb, signal));
    await h.session.start(h.request);
    expect(h.view.state.doc.toString()).toContain("replacement text");
    expect(h.controller.isActive).toBe(true);
    // the merge controller saw edits but no human decision ⇒ nothing was written back
    expect(h.progress).toEqual([]);
    expect(h.saved).toEqual([]);
    const tr = h.view.state.update({ changes: { from: 0, to: 0, insert: "" }, annotations: Transaction.userEvent.of(CMD_K_USER_EVENT) });
    expect(tr.annotation(Transaction.userEvent)).toBe("input.cmdk");
  });
});

describe("Cmd+K Edit in the read view (word-level review later, no editor diff)", () => {
  it("streams the candidate without mounting the merge view and leaves no review/progress behind", async () => {
    const h = harness((_i, cb, signal) => streamText("replacement text", 4, 5, cb, signal), { showDiff: () => false });
    const running = h.session.start(h.request);
    await sleep(30);
    // while streaming the merge view must NOT be active (the read view never shows the editor diff)
    expect(h.controller.isActive).toBe(false);
    await running;
    expect(h.view.state.doc.toString()).toContain("replacement text");
    expect(h.controller.isActive).toBe(false);
    expect(h.progress).toEqual([]);
    expect(h.saved).toEqual([]);
    // the preview then restores the original: nothing is persisted until the human accepts units
    await h.session.abort();
    expect(h.view.state.doc.toString()).toBe(DOC);
    expect(h.getLocked()).toBe(false);
  });
});

describe("Cmd+K error → retry keeps the instruction and the document", () => {
  it("a failed stream leaves the text untouched; retrying with the same request streams normally", async () => {
    let attempts = 0;
    const h = harness(async (input, cb, signal) => {
      attempts += 1;
      if (attempts === 1) throw new Error("LLM_ERROR: content.some is not a function");
      await streamText("retry works", 3, 5, cb, signal);
    });
    await h.session.start({ ...h.request, instruction: "把一天改成两天" });
    expect(h.snaps.at(-1)).toMatchObject({ phase: "error", error: "LLM_ERROR: content.some is not a function" });
    expect(h.view.state.doc.toString()).toBe(DOC);
    expect(h.getLocked()).toBe(false);
    // the panel's 重试 calls start() again with the very same request
    await h.session.start({ ...h.request, instruction: "把一天改成两天" });
    expect(h.snaps.at(-1)).toMatchObject({ phase: "done", run: { instruction: "把一天改成两天" } });
    expect(h.view.state.doc.toString()).toContain("retry works");
    expect(attempts).toBe(2);
  });
});

describe("Cmd+K Ask: zero document changes", () => {
  it("streams the answer into the panel buffer only", async () => {
    const answer = "- 要点一\n- 要点二 $\\mathcal{O}(n \\log n)$";
    const h = harness((input, cb, signal) => streamText(answer, 5, 5, cb, signal));
    await h.session.start({ ...h.request, mode: "ask", instruction: "解释" });
    expect(h.view.state.doc.toString()).toBe(DOC);
    expect(h.view.changes).toBe(0);
    expect(h.controller.isActive).toBe(false);
    expect(h.getLocked()).toBe(false);
    expect(h.snaps.at(-1)).toMatchObject({ phase: "done", buffer: answer });
    await h.session.confirm(); // Ask: just dismisses
    expect(h.saved).toEqual([]);
    expect(h.snaps.at(-1)?.phase).toBe("idle");
  });
});

describe("Cmd+K surgical span updates & thinking feedback", () => {
  it("never dispatches a 0..doc.length full replace during streaming or abort, and preserves scrollTop", async () => {
    const h = harness(async (_input, cb, signal) => {
      cb.onThinking?.();
      await sleep(10);
      await streamText("局部流式改写结果", 2, 15, cb, signal);
    });
    h.view.scrollDOM.scrollTop = 640;
    await h.session.start(h.request);
    // Thinking flag toggled on before first text delta, then cleared once text streamed
    expect(h.snaps.some((s) => s.thinking === true)).toBe(true);
    expect(h.snaps.at(-1)?.thinking).toBe(false);
    expect(h.view.changeSpans.length).toBeGreaterThan(0);
    for (const span of h.view.changeSpans) {
      expect(span.from).toBeGreaterThanOrEqual(SEL_FROM);
    }
    expect(h.view.scrollDOM.scrollTop).toBe(640);

    const spansBeforeAbort = h.view.changeSpans.length;
    await h.session.abort();
    expect(h.view.state.doc.toString()).toBe(DOC);
    expect(h.view.changeSpans.length).toBeGreaterThan(spansBeforeAbort);
    for (const span of h.view.changeSpans.slice(spansBeforeAbort)) {
      expect(span.from).toBeGreaterThanOrEqual(SEL_FROM);
    }
    expect(h.view.scrollDOM.scrollTop).toBe(640);
  });
});
