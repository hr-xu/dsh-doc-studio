// @vitest-environment jsdom
import { act, createElement, createRef } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { Compartment, EditorState, Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ExternalSyncAnnotation, MergeDiffController } from "../src/extensions/merge-diff.js";
import { mathPreview, MathWidget, scanMath } from "../src/extensions/math-preview.js";
import { SseFrameParser, subscribeSse } from "../src/sse.js";
import { createHttpAdapter, createMockAdapter, HttpError } from "../src/api.js";
import { createMockStore } from "../src/samples.js";
import { CommentRail } from "../src/components/CommentRail.js";
import { DocStudioView, type DocStudioViewHandle } from "../src/components/DocStudioView.js";
import type { CommentThread, StudioEvent, SyncState } from "../src/types.js";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function setTextareaValue(el: HTMLTextAreaElement, value: string): void {
  const proto = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
  proto?.set?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("Performance & correctness regressions", () => {
  it("P0-4: programmatic ExternalSyncAnnotation replaceDoc during active merge review never triggers onProgress reject", () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const mergeComp = new Compartment();
    const onProgress = vi.fn();
    let controller: MergeDiffController | null = null;
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: "Line 1\nAgent edit 1\nLine 3\n",
        extensions: [
          mergeComp.of([]),
          EditorView.updateListener.of((u) => controller?.handleUpdate(u)),
        ],
      }),
    });
    controller = new MergeDiffController(view, mergeComp, { onProgress });
    controller.enter("Line 1\nOriginal\nLine 3\n");
    expect(controller.isActive).toBe(true);
    expect(controller.remaining).toBe(1);

    view.dispatch({
      changes: { from: 7, to: 19, insert: "Agent edit 2" },
      annotations: ExternalSyncAnnotation.of(true),
    });

    expect(onProgress).not.toHaveBeenCalled();
    expect(controller.isActive).toBe(true);
    expect(view.state.doc.toString()).toBe("Line 1\nAgent edit 2\nLine 3\n");

    view.destroy();
    parent.remove();
  });

  it("P0-2 & P2-01: scanMath handles 4,000 heavily commented TeX lines in linear time and protects verbatim lines with inline %", () => {
    const lines: string[] = [];
    for (let i = 0; i < 4000; i++) {
      lines.push(`x_${i} + \\alpha % comment line ${i} with $fake$ and \\begin{equation}`);
    }
    lines[100] = "Real inline $a + b$ % trailing $ignored$";
    lines[2000] = "$$E = mc^2$$";
    const doc = lines.join("\n");

    scanMath(doc, 0, doc.length, "tex");
    const t0 = performance.now();
    const spans = scanMath(doc, 0, doc.length, "tex");
    const elapsed = performance.now() - t0;

    expect(spans.length).toBe(2);
    expect(spans[0]!.tex).toBe("a + b");
    expect(spans[1]!.tex).toBe("E = mc^2");
    expect(elapsed).toBeLessThan(25);

    // P2-01: verbatim opener + inline comment on the same line must not produce out-of-order excluded ranges
    const verbatimDoc = "\\begin{verbatim} $x$ % example\n$y$\n\\end{verbatim}\n";
    expect(scanMath(verbatimDoc, 0, verbatimDoc.length, "tex")).toEqual([]);
  });

  it("P1-05: mathPreview keeps widget macros stable on plain prose edits and refreshes macros after IME compose ends", () => {
    const doc = [
      "\\documentclass{article}",
      "\\newcommand{\\R}{\\mathbb{R}}",
      "\\begin{document}",
      "Intro prose here.",
      "\\begin{equation}",
      "x \\in \\R",
      "\\end{equation}",
      "\\end{document}",
    ].join("\n");

    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const view = new EditorView({
      parent,
      state: EditorState.create({ doc, extensions: [mathPreview({ kind: "tex" })] }),
    });

    const getDisplayWidget = (v: EditorView): MathWidget | null => {
      const decos = v.state.facet(EditorView.decorations);
      for (const d of decos) {
        const set = typeof d === "function" ? d(v) : d;
        const iter = set.iter();
        while (iter.value) {
          const w = iter.value.spec.widget;
          if (w instanceof MathWidget && w.display) return w;
          iter.next();
        }
      }
      return null;
    };

    const w0 = getDisplayWidget(view);
    expect(w0).not.toBeNull();
    expect(w0!.macros?.["\\R"]).toBe("\\mathbb{R}");

    // Plain prose edit on line 4 must preserve exact cached macros reference
    const insertAt = doc.indexOf("here.") + 5;
    view.dispatch({ changes: { from: insertAt, insert: " more text" } });
    const w1 = getDisplayWidget(view);
    expect(w1).not.toBeNull();
    expect(w1!.macros).toBe(w0!.macros);

    // Edit macro via IME `input.type.compose.start`, then post-compose update -> must flush to new macro!
    const macroPos = view.state.doc.toString().indexOf("\\mathbb{R}");
    view.dispatch({
      changes: { from: macroPos, to: macroPos + "\\mathbb{R}".length, insert: "\\mathbf{R}" },
      annotations: Transaction.userEvent.of("input.type.compose.start"),
    });
    view.dispatch({ selection: { anchor: 0 } });
    const w2 = getDisplayWidget(view);
    expect(w2).not.toBeNull();
    expect(w2!.macros?.["\\R"]).toBe("\\mathbf{R}");

    view.destroy();
    parent.remove();
  });

  it("P1-2 & P2-02: SseFrameParser handles 4 MiB chunked frame and 8,000 LF-only small frames in linear time", () => {
    const payload = "x".repeat(4 * 1024 * 1024);
    const raw = `id: 42\nevent: sync\ndata: ${payload}\r\n\r\nid: 43\nevent: rotate\ndata: {}\n\n`;
    const chunkSize = 16 * 1024;

    const parser = new SseFrameParser();
    const t0 = performance.now();
    const out = [];
    for (let i = 0; i < raw.length; i += chunkSize) {
      out.push(...parser.push(raw.slice(i, i + chunkSize)));
    }
    out.push(...parser.flush());
    const elapsedLarge = performance.now() - t0;

    expect(out.length).toBe(2);
    expect(out[0]!.id).toBe("42");
    expect(out[0]!.data.length).toBe(payload.length);
    expect(out[1]!.event).toBe("rotate");
    expect(elapsedLarge).toBeLessThan(60);

    // P2-02: 8,000 LF-only small frames in a single chunk must stay linear (<25ms)
    const many = Array.from({ length: 8000 }, (_, i) => `id: ${i}\nevent: ping\ndata: {}\n\n`).join("");
    const p2 = new SseFrameParser();
    const t1 = performance.now();
    const frames = p2.push(many);
    const elapsedMany = performance.now() - t1;
    expect(frames.length).toBe(8000);
    expect(elapsedMany).toBeLessThan(25);
  });

  it("P1-02A: subscribeSse upgrades lastEventId=now to numeric seq immediately on ready frame before disconnect", async () => {
    const seenUrls: string[] = [];
    const ac = new AbortController();
    let call = 0;
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      seenUrls.push(String(input));
      call++;
      const enc = new TextEncoder();
      if (call === 1) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(enc.encode('id: 77\nevent: ready\ndata: {"seq":77}\n\n'));
              c.close();
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      ac.abort();
      return new Response(new ReadableStream<Uint8Array>({ start(c) { c.close(); } }), { status: 200 });
    }) as unknown as typeof fetch;

    await subscribeSse("http://127.0.0.1:9999/api/doc-studio/events?workdir=/w&lastEventId=now", {
      signal: ac.signal,
      fetchImpl: mockFetch,
      rotateDelayMs: 5,
      onFrame: () => {},
    });

    expect(seenUrls[0]).toContain("lastEventId=now");
    expect(seenUrls[1]).toContain("lastEventId=77");
  });

  it("P1-1: shared SSE hub multiplexes multiple tabs in one workdir onto a single connection", async () => {
    const openedUrls: string[] = [];
    let pushChunk: ((text: string) => void) | null = null;
    let aborted = false;

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      openedUrls.push(String(input));
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const enc = new TextEncoder();
          pushChunk = (text: string) => controller.enqueue(enc.encode(text));
          init?.signal?.addEventListener(
            "abort",
            () => {
              aborted = true;
              try {
                controller.close();
              } catch {
                // ignore
              }
            },
            { once: true },
          );
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;

    const adapterA = createHttpAdapter({ baseURI: "http://127.0.0.1:9999/", fetchImpl: mockFetch });
    const adapterB = createHttpAdapter({ baseURI: "http://127.0.0.1:9999/", fetchImpl: mockFetch });
    const eventsA: StudioEvent[] = [];
    const eventsB: StudioEvent[] = [];

    const unsubA = adapterA.subscribeEvents("/ws/paper", (ev) => eventsA.push(ev));
    const unsubB = adapterB.subscribeEvents("/ws/paper", (ev) => eventsB.push(ev));

    await vi.waitFor(() => expect(openedUrls.length).toBe(1));
    expect(openedUrls[0]).toContain("lastEventId=now");
    expect(openedUrls[0]).toContain("compact=1");

    pushChunk?.(
      `id: 10\nevent: sync\ndata: ${JSON.stringify({
        seq: 10,
        workdir: "/ws/paper",
        file: "main.tex",
        baselineHash: "h1",
        diskHash: "h2",
        hasExternalDiff: true,
        editorDirty: false,
        compact: true,
      })}\n\n`,
    );

    await vi.waitFor(() => {
      expect(eventsA.length).toBe(1);
      expect(eventsB.length).toBe(1);
    });
    expect(eventsA[0]!.type === "sync" && eventsA[0]!.state.compact).toBe(true);

    unsubA();
    expect(aborted).toBe(false);
    unsubB();
    expect(aborted).toBe(true);
  });

  it("P1-03: CommentRail preserves file-note, inline-edit, and failed-reply drafts across archive/card switches", async () => {
    const threads: CommentThread[] = [
      {
        id: "t1",
        file: "doc.md",
        scope: "selection",
        status: "open",
        anchor: { exact: "Sentence one", prefix: "", suffix: "", hintStartLine: 1, hintEndLine: 1 },
        resolvedRange: { from: 0, to: 12, startLine: 1, endLine: 1 },
        messages: [
          { id: "m1", author: "user", role: "human", body: "Original note", createdAt: "2026-12-22T00:00:00Z" },
          { id: "m2", author: "codex", role: "agent", body: "Agent reply", createdAt: "2026-12-22T00:01:00Z" },
        ],
        updatedAt: "2026-12-22T00:01:00Z",
      },
      {
        id: "t2",
        file: "doc.md",
        scope: "selection",
        status: "open",
        anchor: { exact: "Sentence two", prefix: "", suffix: "", hintStartLine: 3, hintEndLine: 3 },
        resolvedRange: { from: 20, to: 32, startLine: 3, endLine: 3 },
        messages: [
          { id: "m3", author: "user", role: "human", body: "Second note", createdAt: "2026-12-22T00:02:00Z" },
        ],
        updatedAt: "2026-12-22T00:02:00Z",
      },
      {
        id: "t_arch",
        file: "doc.md",
        scope: "selection",
        status: "resolved",
        anchor: { exact: "Old", prefix: "", suffix: "", hintStartLine: 5, hintEndLine: 5 },
        messages: [{ id: "m4", author: "user", role: "human", body: "Archived", createdAt: "2026-12-22T00:00:00Z" }],
        updatedAt: "2026-12-22T00:00:00Z",
      },
    ];

    const onReply = vi.fn().mockRejectedValueOnce(new Error("network down"));
    let activeId: string | null = "t2";
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    const baseProps = () => ({
      threads,
      activeId,
      workdir: "/w",
      file: "doc.md",
      author: "user",
      onSelect: (id: string | null) => {
        activeId = id;
      },
      onReply,
      onResolve: vi.fn(),
      onAddFileNote: vi.fn(),
      onCompose: vi.fn(),
      onEditMessage: vi.fn(),
    });

    const findBtn = (text: string) =>
      Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes(text))!;

    act(() => root.render(createElement(CommentRail, baseProps())));

    // 1) FileNoteComposer survives toggling into Archive and returning
    act(() => findBtn("整篇").click());
    const fileBox = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="整篇批注内容"]')!;
    act(() => setTextareaValue(fileBox, "Keep this whole-doc draft"));
    act(() => findBtn("归档 1").click());
    act(() => findBtn("返回待处理").click());
    expect(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="整篇批注内容"]')!.value).toBe("Keep this whole-doc draft");

    // 2) ReplyComposer survives failed submit + further edit + card switch
    act(() => findBtn("回复").click());
    const replyBox = container.querySelector<HTMLTextAreaElement>('textarea[placeholder="回复…"]')!;
    act(() => setTextareaValue(replyBox, "First attempt"));
    await act(async () => {
      const sendBtn = Array.from(replyBox.closest(".ds-card-compose")!.querySelectorAll("button")).find((b) => b.textContent === "发送") as HTMLButtonElement;
      sendBtn.click();
    });
    expect(onReply).toHaveBeenCalledWith("t2", "First attempt");
    // Must still be open & editable after failure!
    const stillOpenReply = container.querySelector<HTMLTextAreaElement>('textarea[placeholder="回复…"]')!;
    act(() => setTextareaValue(stillOpenReply, "Edited after failure"));

    // Switch away to null then back to t2 -> edited reply must still be there!
    activeId = null;
    act(() => root.render(createElement(CommentRail, baseProps())));
    activeId = "t2";
    act(() => root.render(createElement(CommentRail, baseProps())));
    expect(container.querySelector<HTMLTextAreaElement>('textarea[placeholder="回复…"]')!.value).toBe("Edited after failure");

    // #W6 P1-03a: 「收起」 collapses the reply box WITHOUT deleting the draft; reopening restores it
    act(() => {
      const collapseBtn = Array.from(container.querySelectorAll(".ds-card-compose button")).find((b) => b.textContent === "收起") as HTMLButtonElement;
      collapseBtn.click();
    });
    expect(container.querySelector('textarea[placeholder="回复…"]')).toBeNull();
    act(() => findBtn("回复").click());
    expect(container.querySelector<HTMLTextAreaElement>('textarea[placeholder="回复…"]')!.value).toBe("Edited after failure");

    // #W6 P1-03b & #W7 P1-02: While reply submission is in flight, switching cards and returning keeps
    // textarea disabled/locked — AND if the in-flight submission REJECTS, the remounted textarea
    // immediately unlocks with the draft intact!
    let rejectInFlight!: (err: Error) => void;
    onReply.mockImplementationOnce(() => new Promise<void>((_, rej) => { rejectInFlight = rej; }));
    act(() => {
      const sendBtn = Array.from(container.querySelector<HTMLTextAreaElement>('textarea[placeholder="回复…"]')!.closest(".ds-card-compose")!.querySelectorAll("button")).find((b) => b.textContent === "发送") as HTMLButtonElement;
      sendBtn.click();
    });
    // Switch away and back while still in flight
    activeId = null;
    act(() => root.render(createElement(CommentRail, baseProps())));
    activeId = "t2";
    act(() => root.render(createElement(CommentRail, baseProps())));
    expect(container.querySelector<HTMLTextAreaElement>('textarea[placeholder="回复…"]')!.disabled).toBe(true);
    // Reject the in-flight request -> remounted composer MUST re-enable immediately and keep draft!
    await act(async () => {
      rejectInFlight(new Error("timeout"));
    });
    const recoveredReply = container.querySelector<HTMLTextAreaElement>('textarea[placeholder="回复…"]')!;
    expect(recoveredReply.disabled).toBe(false);
    expect(recoveredReply.value).toBe("Edited after failure");

    act(() => root.unmount());
    container.remove();
  });

  it("P0-02 & P1-01: DocStudioView protects newer typing during in-flight compact fetch and retains pending sync on failure/re-hide", async () => {
    const origRO = globalThis.ResizeObserver;
    const origIO = globalThis.IntersectionObserver;
    const ioCallbacks: Array<(entries: Array<{ isIntersecting: boolean; boundingClientRect: { width: number; height: number } }>) => void> = [];
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    globalThis.IntersectionObserver = class {
      constructor(cb: (entries: Array<{ isIntersecting: boolean; boundingClientRect: { width: number; height: number } }>) => void) {
        ioCallbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver;

    const store = createMockStore();
    store.docs.set("live.md", { content: "Line A\nLine B\nLine C\n", storageMode: "sidecar", hash: 1 });
    const base = createMockAdapter(store, 0);

    const listeners = new Set<(ev: StudioEvent) => void>();
    const pendingFetches: Array<{ resolve: (s: SyncState) => void; reject: (e: Error) => void; draft?: string }> = [];
    let holdFetches = false;

    const adapter = {
      ...base,
      subscribeEvents: (_workdir: string, onEvent: (ev: StudioEvent) => void) => {
        listeners.add(onEvent);
        return () => listeners.delete(onEvent);
      },
      watchSync: vi.fn(async (input) => {
        if (holdFetches && input.readOnly) {
          return new Promise<SyncState>((resolve, reject) => {
            pendingFetches.push({ resolve, reject, draft: input.localDraftText });
          });
        }
        return base.watchSync(input);
      }),
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const ref = createRef<DocStudioViewHandle>();

    try {
      act(() => root.render(createElement(DocStudioView, { ref, adapter, workdir: "/w", file: "live.md", author: "user" })));
      await vi.waitFor(() => expect(ref.current?.getDoc()).toBe("Line A\nLine B\nLine C\n"));

      // User types local draft D1
      act(() => {
        ref.current!.applyLocalEdit(() => "Local D1\nLine B\nLine C\n");
      });

      // External Agent updates Line C -> compact SSE arrives while fetches are held
      holdFetches = true;
      act(() => {
        for (const l of listeners) {
          l({
            type: "sync",
            seq: 5,
            workdir: "/w",
            state: {
              file: "live.md",
              baselineText: "",
              baselineHash: "h0",
              diskText: "",
              diskHash: "h1",
              hasExternalDiff: true,
              editorDirty: true,
              compact: true,
            },
          });
        }
      });

      await vi.waitFor(() => expect(pendingFetches.length).toBe(1));
      expect(pendingFetches[0]!.draft).toBe("Local D1\nLine B\nLine C\n");

      // While R1 (based on D1) is in flight, user keeps typing -> D2!
      act(() => {
        ref.current!.applyLocalEdit(() => "Local D2\nLine B\nLine C\n");
      });

      // R1 resolves with stale merge based on D1 -> MUST NOT overwrite D2, and MUST queue fresh R2 with D2!
      await act(async () => {
        pendingFetches[0]!.resolve({
          file: "live.md",
          baselineText: "Line A\nLine B\nLine C\n",
          baselineHash: "h0",
          diskText: "Line A\nLine B\nAgent C\n",
          diskHash: "h1",
          hasExternalDiff: true,
          editorDirty: true,
          mergedText: "Local D1\nLine B\nAgent C\n",
        });
      });

      expect(ref.current?.getDoc()).toBe("Local D2\nLine B\nLine C\n");
      await vi.waitFor(() => expect(pendingFetches.length).toBe(2));
      expect(pendingFetches[1]!.draft).toBe("Local D2\nLine B\nLine C\n");

      // P1-01: Hide the tab while R2 is still in flight; R2 resolves while hidden -> must retain pending sync!
      act(() => {
        for (const cb of ioCallbacks) cb([{ isIntersecting: false, boundingClientRect: { width: 0, height: 0 } }]);
      });
      await act(async () => {
        pendingFetches[1]!.resolve({
          file: "live.md",
          baselineText: "Line A\nLine B\nLine C\n",
          baselineHash: "h0",
          diskText: "Line A\nLine B\nAgent C\n",
          diskHash: "h1",
          hasExternalDiff: true,
          editorDirty: true,
          mergedText: "Local D2\nLine B\nAgent C\n",
        });
      });
      // Still untouched while hidden
      expect(ref.current?.getDoc()).toBe("Local D2\nLine B\nLine C\n");

      // Return tab to foreground -> triggers R3 automatically and applies fresh merge!
      act(() => {
        for (const cb of ioCallbacks) cb([{ isIntersecting: true, boundingClientRect: { width: 800, height: 600 } }]);
      });
      await vi.waitFor(() => expect(pendingFetches.length).toBe(3));
      await act(async () => {
        pendingFetches[2]!.resolve({
          file: "live.md",
          baselineText: "Line A\nLine B\nLine C\n",
          baselineHash: "h0",
          diskText: "Line A\nLine B\nAgent C\n",
          diskHash: "h1",
          hasExternalDiff: true,
          editorDirty: true,
          mergedText: "Local D2\nLine B\nAgent C\n",
        });
      });

      expect(ref.current?.getDoc()).toBe("Local D2\nLine B\nAgent C\n");
    } finally {
      act(() => root.unmount());
      container.remove();
      globalThis.ResizeObserver = origRO;
      globalThis.IntersectionObserver = origIO;
    }
  });

  it("#W6 P0-02, P0-03 & P1-02: save 409 guards newer typing, conflict review sends expectedHash, and failure retries + ignores stale seq", async () => {
    const origRO = globalThis.ResizeObserver;
    const origIO = globalThis.IntersectionObserver;
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    globalThis.IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver;

    const store = createMockStore();
    store.docs.set("guard.md", { content: "A\nB\nC\n", storageMode: "sidecar", hash: 1 });
    const base = createMockAdapter(store, 0);

    const listeners = new Set<(ev: StudioEvent) => void>();
    const pendingWatch: Array<{ resolve: (s: SyncState) => void; reject: (e: Error) => void; draft?: string }> = [];
    const resolveCalls: Array<{ expectedHash?: string }> = [];
    let interceptWatch = false;

    const adapter = {
      ...base,
      subscribeEvents: (_workdir: string, onEvent: (ev: StudioEvent) => void) => {
        listeners.add(onEvent);
        return () => listeners.delete(onEvent);
      },
      saveDoc: vi.fn(async () => {
        throw new HttpError(409, "conflict", "VERSION_CONFLICT", { currentHash: "hash_v1", currentContent: "AgentA\nB\nC\n" });
      }),
      watchSync: vi.fn(async (input) => {
        if (interceptWatch) {
          return new Promise<SyncState>((resolve, reject) => {
            pendingWatch.push({ resolve, reject, draft: input.localDraftText });
          });
        }
        return base.watchSync(input);
      }),
      resolveSync: vi.fn(async (input) => {
        resolveCalls.push({ expectedHash: input.expectedHash });
        throw new HttpError(409, "disk advanced to v2", "VERSION_CONFLICT", { currentHash: "hash_v2", currentContent: "AgentV2\nB\nC\n" });
      }),
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const ref = createRef<DocStudioViewHandle>();

    try {
      act(() => root.render(createElement(DocStudioView, { ref, adapter, workdir: "/w", file: "guard.md", author: "user" })));
      await vi.waitFor(() => expect(ref.current?.getDoc()).toBe("A\nB\nC\n"));

      // P0-02: Trigger save 409 while intercepting recovery watchSync; user keeps typing -> D2
      act(() => ref.current!.applyLocalEdit(() => "Human1\nB\nC\n"));
      interceptWatch = true;
      const saveBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("保存"))!;
      act(() => saveBtn.click());
      await vi.waitFor(() => expect(pendingWatch.length).toBe(1));

      // Keep typing while 409 recovery watchSync is in flight
      act(() => ref.current!.applyLocalEdit(() => "Human2\nB\nC\n"));
      // Stale recovery merge for Human1 returns -> MUST NOT overwrite Human2, queues fresh fetch #2!
      await act(async () => {
        pendingWatch[0]!.resolve({
          file: "guard.md",
          baselineText: "A\nB\nC\n",
          baselineHash: "h0",
          diskText: "A\nB\nAgentC\n",
          diskHash: "hash_v1",
          hasExternalDiff: true,
          editorDirty: true,
          mergedText: "Human1\nB\nAgentC\n",
        });
      });
      expect(ref.current?.getDoc()).toBe("Human2\nB\nC\n");
      await vi.waitFor(() => expect(pendingWatch.length).toBe(2));

      // P1-02: Fetch #2 rejects transiently -> foreground retry or next event recovers; also test superseding fetch #2 with newer seq
      await act(async () => {
        pendingWatch[1]!.reject(new Error("transient network error"));
      });

      // Deliver a conflict snapshot via SSE -> enter conflict banner with diskHash="hash_v1"
      act(() => {
        for (const l of listeners) {
          l({
            type: "sync",
            seq: 20,
            workdir: "/w",
            state: {
              file: "guard.md",
              baselineText: "A\nB\nC\n",
              baselineHash: "h0",
              diskText: "AgentA\nB\nC\n",
              diskHash: "hash_v1",
              hasExternalDiff: true,
              editorDirty: true,
              hasConflict: true,
              conflictCount: 1,
            },
          });
        }
      });

      // P0-03: Click 「审阅磁盘变更（暂存本地草稿）」 -> enters MergeDiff with reviewDiskHashRef="hash_v1"
      const reviewBtn = await vi.waitFor(() => {
        const b = Array.from(container.querySelectorAll("button")).find((el) => el.textContent?.includes("审阅磁盘变更"));
        expect(b).toBeTruthy();
        return b!;
      });
      act(() => reviewBtn.click());

      // Click 「全部接受」 -> resolveSync MUST carry expectedHash: "hash_v1"!
      const acceptAllBtn = await vi.waitFor(() => {
        const b = Array.from(container.querySelectorAll("button")).find((el) => el.textContent === "全部接受");
        expect(b).toBeTruthy();
        return b!;
      });
      await act(async () => acceptAllBtn.click());
      expect(resolveCalls.length).toBeGreaterThanOrEqual(1);
      expect(resolveCalls[0]!.expectedHash).toBe("hash_v1");

      // P1-02: Stale comments event with lower seq must NOT overwrite newer comments
      act(() => {
        for (const l of listeners) {
          l({
            type: "comments",
            seq: 30,
            workdir: "/w",
            file: "guard.md",
            storageMode: "sidecar",
            threads: [{ id: "newer", file: "guard.md", scope: "file", status: "open", messages: [{ id: "m1", author: "user", role: "human", body: "Newer thread", createdAt: "2026-12-22T00:00:00Z" }], updatedAt: "2026-12-22T00:00:00Z" }],
          });
          l({
            type: "comments",
            seq: 10,
            workdir: "/w",
            file: "guard.md",
            storageMode: "sidecar",
            threads: [],
          });
        }
      });
      expect(container.textContent).toContain("1");
    } finally {
      act(() => root.unmount());
      container.remove();
      globalThis.ResizeObserver = origRO;
      globalThis.IntersectionObserver = origIO;
    }
  });

  it("#W7 P0-01, P0-02 & P1-01: dirty tab never inherits another tab's baseline, missing diskHash blocks overwrite, fast-path seq invalidates stale fetch, and undo-to-baseline enters review", async () => {
    const origRO = globalThis.ResizeObserver;
    const origIO = globalThis.IntersectionObserver;
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    globalThis.IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver;

    const store = createMockStore();
    store.docs.set("shared.md", { content: "a\nb\nc\n", storageMode: "sidecar", hash: 1 });
    const base = createMockAdapter(store, 0);

    const listeners = new Set<(ev: StudioEvent) => void>();
    const pendingWatch: Array<{ resolve: (s: SyncState) => void }> = [];
    let holdWatch = false;
    const resolveSyncSpy = vi.fn(base.resolveSync.bind(base));
    let failSaveWithoutHash = false;

    const adapter = {
      ...base,
      subscribeEvents: (_workdir: string, onEvent: (ev: StudioEvent) => void) => {
        listeners.add(onEvent);
        return () => listeners.delete(onEvent);
      },
      saveDoc: vi.fn(async (w: string, f: string, c: string, opts?: { expectedHash?: string }) => {
        if (failSaveWithoutHash) {
          // Incomplete 409 without currentHash
          throw new HttpError(409, "conflict without hash", "VERSION_CONFLICT", { currentContent: "Other\nb\nc\n" });
        }
        return base.saveDoc(w, f, c, opts);
      }),
      watchSync: vi.fn(async (input) => {
        if (holdWatch) {
          return new Promise<SyncState>((resolve) => {
            pendingWatch.push({ resolve });
          });
        }
        return base.watchSync(input);
      }),
      resolveSync: resolveSyncSpy,
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const ref = createRef<DocStudioViewHandle>();

    try {
      act(() => root.render(createElement(DocStudioView, { ref, adapter, workdir: "/w", file: "shared.md", author: "user" })));
      await vi.waitFor(() => expect(ref.current?.getDoc()).toBe("a\nb\nc\n"));
      const origBaselineHash = (await base.openDoc("/w", "shared.md")).baselineHash;

      // #W7/#W8 P1-01a: seq=10 compact fetch in flight -> seq=11 comments arrive while in flight ->
      // seq=12 compact fast-path confirms doc matches baseline -> stale seq=10 fetch is discarded AND
      // queued seq=11 comment is immediately visible without any extra event or tab switch!
      holdWatch = true;
      act(() => {
        for (const l of listeners) {
          l({
            type: "sync",
            seq: 10,
            workdir: "/w",
            state: { file: "shared.md", baselineText: "", baselineHash: origBaselineHash, diskText: "", diskHash: "temp_hash", hasExternalDiff: true, editorDirty: false, compact: true },
          });
        }
      });
      await vi.waitFor(() => expect(pendingWatch.length).toBe(1));
      // seq=11 comments arrive while seq=10 sync fetch is in flight -> queued in pendingBgCommentsRef
      act(() => {
        for (const l of listeners) {
          l({
            type: "comments",
            seq: 11,
            workdir: "/w",
            file: "shared.md",
            storageMode: "sidecar",
            threads: [
              {
                id: "c_queued",
                file: "shared.md",
                scope: "file",
                status: "open",
                messages: [{ id: "m_q", author: "user", role: "human", body: "Queued during sync", createdAt: "2026-12-22T00:00:00Z" }],
                updatedAt: "2026-12-22T00:00:00Z",
              },
            ],
          });
        }
      });
      // seq=12 arrives: disk reverted back to original baseline -> hits compact fast-path no-op & flushes seq=11 comments!
      act(() => {
        for (const l of listeners) {
          l({
            type: "sync",
            seq: 12,
            workdir: "/w",
            state: { file: "shared.md", baselineText: "", baselineHash: origBaselineHash, diskText: "", diskHash: origBaselineHash, hasExternalDiff: false, editorDirty: false, compact: true },
          });
        }
      });
      // Now stale seq=10 fetch returns with old diff -> MUST be discarded!
      await act(async () => {
        pendingWatch[0]!.resolve({
          file: "shared.md",
          baselineText: "a\nb\nc\n",
          baselineHash: origBaselineHash,
          diskText: "stale\nb\nc\n",
          diskHash: "temp_hash",
          hasExternalDiff: true,
          editorDirty: false,
        });
      });
      expect(ref.current?.getDoc()).toBe("a\nb\nc\n");
      // Queued seq=11 comment badge ("1") must already be rendered without any extra event!
      expect(container.querySelector('.ds-rail-badge')?.textContent ?? container.textContent).toContain("1");
      holdWatch = false;

      // #W7 P1-01b: User edits then undoes back to exact baseline while dirtyRef is true -> external diff enters review!
      act(() => ref.current!.applyLocalEdit(() => "a\nb\ntemp\n"));
      act(() => ref.current!.applyLocalEdit(() => "a\nb\nc\n"));
      act(() => {
        for (const l of listeners) {
          l({
            type: "sync",
            seq: 13,
            workdir: "/w",
            state: {
              file: "shared.md",
              baselineText: "a\nb\nc\n",
              baselineHash: origBaselineHash,
              diskText: "a\nb\nagent\n",
              diskHash: "agent_hash",
              hasExternalDiff: true,
              editorDirty: true,
            },
          });
        }
      });
      expect(ref.current?.getDoc()).toBe("a\nb\nagent\n");
      // Exit review cleanly back to baseline
      act(() => {
        for (const l of listeners) {
          l({
            type: "sync",
            seq: 14,
            workdir: "/w",
            state: { file: "shared.md", baselineText: "a\nb\nc\n", baselineHash: origBaselineHash, diskText: "a\nb\nc\n", diskHash: origBaselineHash, hasExternalDiff: false, editorDirty: false },
          });
        }
      });
      expect(ref.current?.getDoc()).toBe("a\nb\nc\n");

      // #W7 P0-01: Tab B edits line 3 while Tab A saves line 1 (advancing shared baselineHash on Host!)
      act(() => ref.current!.applyLocalEdit(() => "a\nb\nB\n"));
      act(() => {
        for (const l of listeners) {
          l({
            type: "sync",
            seq: 15,
            workdir: "/w",
            state: {
              file: "shared.md",
              baselineText: "A\nb\nc\n",
              baselineHash: "tabA_saved_hash",
              diskText: "A\nb\nc\n",
              diskHash: "tabA_saved_hash",
              hasExternalDiff: false,
              editorDirty: true,
            },
          });
        }
      });
      // Tab B MUST show conflict banner instead of silently inheriting Tab A's baselineHash!
      await vi.waitFor(() => {
        expect(container.querySelector('[role="alertdialog"]')).toBeTruthy();
      });
      expect(ref.current?.getDoc()).toBe("a\nb\nB\n");

      // #W7 P0-02: Missing diskHash on conflict banner MUST block resolveSync when clicking 「保留本地修改并覆盖磁盘」
      // Reset conflict and trigger a 409 without currentHash while watchSync fails
      act(() => {
        for (const l of listeners) {
          l({
            type: "sync",
            seq: 16,
            workdir: "/w",
            state: { file: "shared.md", baselineText: "a\nb\nc\n", baselineHash: origBaselineHash, diskText: "a\nb\nc\n", diskHash: origBaselineHash, hasExternalDiff: false, editorDirty: false },
          });
        }
      });
      failSaveWithoutHash = true;
      adapter.watchSync.mockRejectedValueOnce(new Error("offline"));
      const saveBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("保存"))!;
      await act(async () => saveBtn.click());
      const overwriteBtn = await vi.waitFor(() => {
        const b = Array.from(container.querySelectorAll("button")).find((el) => el.textContent?.includes("保留本地修改并覆盖磁盘"));
        expect(b).toBeTruthy();
        return b!;
      });
      resolveSyncSpy.mockClear();
      await act(async () => overwriteBtn.click());
      // Must NOT call resolveSync without expectedHash!
      expect(resolveSyncSpy).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      container.remove();
      globalThis.ResizeObserver = origRO;
      globalThis.IntersectionObserver = origIO;
    }
  });
});
