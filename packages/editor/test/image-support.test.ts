// @vitest-environment jsdom
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act, createElement } from "react";
import {
  buildInsertedImageSnippet,
  computeTexImagePath,
  extractDroppedImageFiles,
  extractPastedImageFiles,
  hasDragImageCandidate,
  inspectDroppedFiles,
  isTexEngineUnsafeImageExt,
  looksLikeImageSrc,
  parseHtmlImgTag,
  parseMarkdownImageDest,
  parseSafeImageSizing,
  parseSafeWidthHint,
  scanFallbackImagesOnLine,
} from "../src/image-syntax.js";
import { assetUrlResolver, buildLivePreview } from "../src/extensions/md-live-preview.js";
import { renderMarkdownHtml } from "../src/components/ReadOnlyView.js";
import { DocStudioView, type DocStudioViewHandle } from "../src/components/DocStudioView.js";
import { createMockAdapter } from "../src/api.js";
import { createMockStore } from "../src/samples.js";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
if (typeof globalThis.ResizeObserver === "undefined") {
  class NoopResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = NoopResizeObserver;
}
if (typeof Range !== "undefined" && !Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} } as unknown as DOMRectList);
  Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
}

function collectWidgetDecos(state: EditorState): Array<{ from: number; to: number; widget: unknown }> {
  const decos = buildLivePreview(state);
  const out: Array<{ from: number; to: number; widget: unknown }> = [];
  decos.between(0, state.doc.length, (from, to, deco) => {
    const spec = deco.spec as { widget?: unknown };
    if (spec.widget) out.push({ from, to, widget: spec.widget });
  });
  return out;
}

describe("image-syntax helpers", () => {
  it("extracts Typora unescaped-space paths and strips optional titles / angle brackets", () => {
    expect(parseMarkdownImageDest("/Users/alice/Library/Application Support/typora-user-images/img.png")).toBe(
      "/Users/alice/Library/Application Support/typora-user-images/img.png",
    );
    expect(parseMarkdownImageDest("</Users/alice/Application Support/img.png>")).toBe(
      "/Users/alice/Application Support/img.png",
    );
    expect(parseMarkdownImageDest('.assets/demo image.png "caption"')).toBe(".assets/demo image.png");
    expect(looksLikeImageSrc("/Users/alice/Application Support/img.png")).toBe(true);
    expect(looksLikeImageSrc(".assets/image-20261228-120000-abcdef.webp")).toBe(true);
    expect(looksLikeImageSrc("javascript:alert(1)")).toBe(false);
    expect(looksLikeImageSrc("data:text/html;base64,PHNjcmlwdD4=")).toBe(false);
  });

  it("distinguishes zoom vs width hints and strips unsafe attributes / arbitrary CSS", () => {
    expect(parseSafeImageSizing(undefined, "zoom: 50%;")).toEqual({ zoomHint: "50%" });
    expect(parseSafeImageSizing("320", undefined)).toEqual({ widthHint: "320px" });
    expect(parseSafeWidthHint(undefined, "zoom: 50%;")).toBe("50%");
    expect(parseSafeWidthHint(undefined, "background: url(javascript:alert(1))")).toBeUndefined();

    const parsed = parseHtmlImgTag(
      '<img src="/Users/alice/Application Support/a.png" alt="图 1" style="zoom:50%;" onerror="alert(1)" />',
    );
    expect(parsed).toEqual({
      src: "/Users/alice/Application Support/a.png",
      alt: "图 1",
      zoomHint: "50%",
    });
    expect(parseHtmlImgTag('<img src="javascript:alert(1)" />')).toBeNull();
  });

  it("scans Typora unescaped-space Markdown images and HTML <img> tags on a line", () => {
    const line =
      'Prefix ![image-1](/Users/alice/Library/Application Support/typora/a (1).png) and <img src=".assets/b.jpg" alt="B" width="60%" /> end';
    const matches = scanFallbackImagesOnLine(line);
    expect(matches).toHaveLength(2);
    expect(matches[0]).toMatchObject({
      kind: "markdown",
      alt: "image-1",
      src: "/Users/alice/Library/Application Support/typora/a (1).png",
    });
    expect(matches[1]).toMatchObject({
      kind: "html",
      alt: "B",
      src: ".assets/b.jpg",
      widthHint: "60%",
    });
  });

  it("handles within-budget (19,999 chars) dense unclosed image markers linearly in both fallback scan and markdown-it", () => {
    // Stay strictly under MAX_FALLBACK_LINE_CHARS (20,000) AND include trailing closing chars so pruning does not short-circuit at length check.
    const prefix = "![a ".repeat(2_200) + "<img src='x ".repeat(800);
    const line = (prefix + " ] ) >").slice(0, 19_999);
    expect(line.length).toBeLessThanOrEqual(19_999);

    const t0 = performance.now();
    const matches = scanFallbackImagesOnLine(line);
    const scanMs = performance.now() - t0;
    expect(matches).toEqual([]);
    expect(scanMs).toBeLessThan(150);

    const t1 = performance.now();
    const html = renderMarkdownHtml(line);
    const mdMs = performance.now() - t1;
    expect(html).toBeTruthy();
    expect(mdMs).toBeLessThan(250);
  });

  it("discriminates real image pastes (including Finder file:// URLs) from rich-text pastes", () => {
    const png = new File(["png"], "My Shot.png", { type: "image/png" });
    const pdf = new File(["pdf"], "report.pdf", { type: "application/pdf" });
    const makeTransfer = (plain: string, files: File[]) =>
      ({
        items: files.map((f) => ({ kind: "file", type: f.type, getAsFile: () => f })),
        files,
        types: ["Files"],
        getData: (type: string) => (type === "text/plain" ? plain : ""),
      }) as unknown as DataTransfer;

    expect(extractPastedImageFiles(makeTransfer("", [png]))).toEqual([png]);
    expect(extractPastedImageFiles(makeTransfer("My Shot.png", [png]))).toEqual([png]);
    expect(extractPastedImageFiles(makeTransfer("file:///Users/alice/My%20Shot.png", [png]))).toEqual([png]);
    expect(extractPastedImageFiles(makeTransfer("这是一段从网页复制的正文", [png]))).toEqual([]);
    expect(extractDroppedImageFiles(makeTransfer("ignored", [png]))).toEqual([png]);
    expect(inspectDroppedFiles(makeTransfer("", [png, pdf]))).toEqual({ images: [png], skippedCount: 1 });
    expect(hasDragImageCandidate(makeTransfer("", [pdf]))).toBe(false);
    expect(hasDragImageCandidate(makeTransfer("", [png]))).toBe(true);
  });

  it("computes LaTeX image paths relative to rootFile and builds snippets", () => {
    expect(computeTexImagePath("chapters/.assets/image-1.png", "main.tex", ".assets/image-1.png")).toBe(
      "chapters/.assets/image-1.png",
    );
    expect(computeTexImagePath("paper/chapters/.assets/image-1.png", "paper/main.tex", ".assets/image-1.png")).toBe(
      "chapters/.assets/image-1.png",
    );
    expect(computeTexImagePath(".assets/image-1.png", "main.tex", ".assets/image-1.png")).toBe(".assets/image-1.png");
    expect(isTexEngineUnsafeImageExt(".assets/a.webp")).toBe(true);
    expect(isTexEngineUnsafeImageExt(".assets/a.png")).toBe(false);
    expect(buildInsertedImageSnippet("md", [".assets/a.png"])).toBe("![](.assets/a.png)");
    expect(buildInsertedImageSnippet("tex", ["chapters/.assets/a.png", "chapters/.assets/b.jpg"])).toBe(
      "\\includegraphics[width=\\linewidth]{chapters/.assets/a.png}\n\n\\includegraphics[width=\\linewidth]{chapters/.assets/b.jpg}",
    );
  });
});

describe("Live Preview image rendering", () => {
  const resolver = (src: string) => `/api/doc-studio/asset?src=${encodeURIComponent(src)}`;

  it("renders Typora unescaped-space paths (including underscores) and HTML <img> as ImageWidget", () => {
    const doc = [
      "Top line",
      "",
      "![img-1](/Users/alice/Library/Application Support/workspace_26_12/image_01.png)",
      "",
      '<img src=".assets/fig_02.png" alt="图2" style="zoom:50%;" />',
      "",
      "`![inline-code](/Users/alice/Application Support/skip.png)`",
      "",
      "```md",
      "![fenced](/Users/alice/Application Support/skip2.png)",
      "```",
    ].join("\n");

    const state = EditorState.create({
      doc,
      selection: { anchor: 0 },
      extensions: [markdown({ base: markdownLanguage }), assetUrlResolver.of(resolver)],
    });
    const widgets = collectWidgetDecos(state);
    const imgWidgets = widgets.filter((w) => (w.widget as { rawSrc?: string }).rawSrc !== undefined);
    expect(imgWidgets).toHaveLength(2);
    expect((imgWidgets[0]!.widget as { rawSrc: string; src: string; alt: string })).toMatchObject({
      rawSrc: "/Users/alice/Library/Application Support/workspace_26_12/image_01.png",
      src: resolver("/Users/alice/Library/Application Support/workspace_26_12/image_01.png"),
      alt: "img-1",
    });
    expect((imgWidgets[1]!.widget as { rawSrc: string; zoomHint?: string })).toMatchObject({
      rawSrc: ".assets/fig_02.png",
      zoomHint: "50%",
    });
  });

  it("unfolds fallback image back to source when the cursor touches it", () => {
    const doc = "Top\n\n![img](/Users/alice/Library/Application Support/demo.png)\n";
    const imgStart = doc.indexOf("![img]");
    const state = EditorState.create({
      doc,
      selection: { anchor: imgStart + 5 },
      extensions: [markdown({ base: markdownLanguage }), assetUrlResolver.of(resolver)],
    });
    const imgWidgets = collectWidgetDecos(state).filter((w) => (w.widget as { rawSrc?: string }).rawSrc !== undefined);
    expect(imgWidgets).toHaveLength(0);
  });
});

describe("ReadOnlyView markdown-it image rendering", () => {
  const resolver = (src: string) => `/api/doc-studio/asset?src=${encodeURIComponent(src)}`;

  it("renders Typora unescaped-space paths and safe standalone/inline <img> while blocking XSS", () => {
    const md = [
      "![shot](/Users/alice/Library/Application Support/typora-user-images/s1.png)",
      "",
      '<img src=".assets/solo.png" alt="Solo" style="zoom:50%;" onerror="alert(1)" />',
      "",
      'Inline <img src=".assets/in.webp" alt="In" width="240" /> text.',
      "",
      '<img src="javascript:alert(1)" alt="bad" />',
      "",
      "<script>alert(1)</script>",
      "",
      "`![code](/Users/alice/Application Support/no.png)`",
    ].join("\n");

    const html = renderMarkdownHtml(md, { resolveAssetUrl: resolver });
    expect(html).toContain(
      `src="${resolver("/Users/alice/Library/Application Support/typora-user-images/s1.png")}"`,
    );
    expect(html).toContain(`src="${resolver(".assets/solo.png")}"`);
    expect(html).toContain('style="zoom: 50%; max-width: 100%;"');
    expect(html).toContain(`src="${resolver(".assets/in.webp")}"`);
    expect(html).toContain('style="width: 240px; max-width: 100%;"');
    expect(html).not.toContain("onerror=");
    expect(html).not.toContain('<img src="javascript:');
    expect(html).toContain("&lt;img src=&quot;javascript:alert(1)&quot;");
    expect(html).not.toContain("<script>");
    expect(html).toContain("<code>![code](/Users/alice/Application Support/no.png)</code>");
  });
});

describe("DocStudioView paste & drag-drop image saving", () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    host?.remove();
    host = null;
  });

  async function mountEditor(
    initialFile: string,
    initialContent: string,
    extraDocs: Record<string, string> = {},
    customizeAdapter?: (adapter: ReturnType<typeof createMockAdapter>) => void,
  ) {
    const store = createMockStore();
    store.docs.set(initialFile, { content: initialContent, storageMode: "sidecar", hash: 1 });
    for (const [k, v] of Object.entries(extraDocs)) {
      store.docs.set(k, { content: v, storageMode: "sidecar", hash: 1 });
    }
    const adapter = createMockAdapter(store, 0);
    customizeAdapter?.(adapter);
    const uploadSpy = vi.spyOn(adapter, "uploadAsset");
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const ref = { current: null as DocStudioViewHandle | null };
    await act(async () => {
      root!.render(createElement(DocStudioView, { ref, adapter, workdir: "/w", file: initialFile }));
    });
    for (let i = 0; i < 40 && (ref.current?.file !== initialFile || ref.current?.getDoc() !== initialContent); i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15));
      });
    }
    expect(ref.current?.file).toBe(initialFile);
    expect(ref.current?.getDoc()).toBe(initialContent);
    return { adapter, uploadSpy, ref, host };
  }

  function dispatchPaste(cmContent: HTMLElement, file: File, plain = "") {
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: {
        items: [{ kind: "file", type: file.type, getAsFile: () => file }],
        files: [file],
        getData: (t: string) => (t === "text/plain" ? plain : ""),
      },
    });
    cmContent.dispatchEvent(pasteEvent);
    return pasteEvent;
  }

  it("pastes a PNG screenshot into .md, uploads to .assets/, and inserts Markdown image syntax", async () => {
    const { uploadSpy, ref, host: container } = await mountEditor("note.md", "# Title\n\n");
    const cmContent = container.querySelector(".cm-content") as HTMLElement;
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const file = new File([pngBytes], "shot.png", { type: "image/png" });

    let pasteEvent!: ClipboardEvent;
    await act(async () => {
      pasteEvent = dispatchPaste(cmContent, file);
    });
    for (let i = 0; i < 30 && !ref.current!.getDoc().includes(".assets/"); i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15));
      });
    }

    expect(pasteEvent.defaultPrevented).toBe(true);
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy.mock.calls[0]![0]).toMatchObject({
      workdir: "/w",
      file: "note.md",
      mimeType: "image/png",
      filename: "shot.png",
    });
    expect(ref.current!.getDoc()).toMatch(/!\[\]\(\.assets\/image-[a-z0-9-]+\.png\)/);
  });

  it("preserves a later selection made while an image upload is still in flight (P0-01)", async () => {
    let resolveUpload!: (v: { relPath: string; workspaceRelPath: string; bytes: number; mimeType: string }) => void;
    const docText = "# Title\n\n\nKeep this important paragraph untouched.\n";
    const { ref, host: container } = await mountEditor("note.md", docText, {}, (adapter) => {
      adapter.uploadAsset = async () =>
        new Promise((resolve) => {
          resolveUpload = resolve;
        });
    });
    const cmContent = container.querySelector(".cm-content") as HTMLElement;
    const cmView = EditorView.findFromDOM(cmContent)!;
    const blankLineOffset = docText.indexOf("\n\n\n") + 2;
    const paraStart = docText.indexOf("Keep this");
    const paraEnd = docText.indexOf("untouched.") + "untouched.".length;

    await act(async () => {
      // Position cursor on the empty line and trigger paste.
      cmView.dispatch({ selection: { anchor: blankLineOffset } });
      const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "big.png", { type: "image/png" });
      dispatchPaste(cmContent, file);
      // Let FileReader resolve and reach adapter.uploadAsset.
      for (let i = 0; i < 40 && !resolveUpload; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      // Meanwhile user moves selection to the paragraph below.
      cmView.dispatch({ selection: { anchor: paraStart, head: paraEnd } });
      resolveUpload({ relPath: ".assets/image-big.png", workspaceRelPath: ".assets/image-big.png", bytes: 4, mimeType: "image/png" });
      await new Promise((r) => setTimeout(r, 30));
    });

    const finalDoc = ref.current!.getDoc();
    expect(finalDoc).toContain("![](.assets/image-big.png)");
    expect(finalDoc).toContain("Keep this important paragraph untouched.");
  });

  it("maps the captured insertion point across edits typed while upload is in flight (P0-01)", async () => {
    let resolveUpload!: (v: { relPath: string; workspaceRelPath: string; bytes: number; mimeType: string }) => void;
    const docText = "Intro\n\nTail\n";
    const { ref, host: container } = await mountEditor("note.md", docText, {}, (adapter) => {
      adapter.uploadAsset = async () =>
        new Promise((resolve) => {
          resolveUpload = resolve;
        });
    });
    const cmContent = container.querySelector(".cm-content") as HTMLElement;
    const cmView = EditorView.findFromDOM(cmContent)!;
    const pasteOffset = docText.indexOf("Tail");

    await act(async () => {
      cmView.dispatch({ selection: { anchor: pasteOffset } });
      const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "slow.png", { type: "image/png" });
      dispatchPaste(cmContent, file);
      for (let i = 0; i < 40 && !resolveUpload; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      // Type before the captured paste point while upload is still pending.
      cmView.dispatch({ changes: { from: 0, to: 0, insert: "PREFIX " } });
      resolveUpload({ relPath: ".assets/image-mapped.png", workspaceRelPath: ".assets/image-mapped.png", bytes: 4, mimeType: "image/png" });
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(ref.current!.getDoc()).toBe("PREFIX Intro\n\n![](.assets/image-mapped.png)Tail\n");
  });

  it("preserves submission order when consecutive pastes finish out of order (P0-01)", async () => {
    const resolvers: Array<(v: { relPath: string; workspaceRelPath: string; bytes: number; mimeType: string }) => void> = [];
    const { ref, host: container } = await mountEditor("note.md", "# Title\n\n", {}, (adapter) => {
      adapter.uploadAsset = async () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        });
    });
    const cmContent = container.querySelector(".cm-content") as HTMLElement;
    const cmView = EditorView.findFromDOM(cmContent)!;

    await act(async () => {
      cmView.dispatch({ selection: { anchor: cmView.state.doc.length } });
      dispatchPaste(cmContent, new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "first.png", { type: "image/png" }));
      dispatchPaste(cmContent, new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "second.png", { type: "image/png" }));
      for (let i = 0; i < 40 && resolvers.length < 1; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(resolvers).toHaveLength(1); // serialized: second waits for first
      resolvers[0]!({ relPath: ".assets/image-first.png", workspaceRelPath: ".assets/image-first.png", bytes: 4, mimeType: "image/png" });
      for (let i = 0; i < 40 && resolvers.length < 2; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(resolvers).toHaveLength(2);
      resolvers[1]!({ relPath: ".assets/image-second.png", workspaceRelPath: ".assets/image-second.png", bytes: 4, mimeType: "image/png" });
      await new Promise((r) => setTimeout(r, 30));
    });

    const out = ref.current!.getDoc();
    expect(out.indexOf("image-first.png")).toBeGreaterThan(-1);
    expect(out.indexOf("image-second.png")).toBeGreaterThan(out.indexOf("image-first.png"));
  });

  it("drops an image into a .tex subfile and inserts path relative to texProject.rootFile (P1-04)", async () => {
    const { uploadSpy, ref, host: container } = await mountEditor(
      "chapters/results.tex",
      "\\section{Results}\n",
      { "main.tex": "\\documentclass{article}\n\\input{chapters/results}\n" },
      (adapter) => {
        adapter.texProject = async () => ({
          rootFile: "main.tex",
          projectFiles: ["main.tex", "chapters/results.tex"],
          engine: "xelatex",
          availableEngines: ["xelatex"],
          hasLatexmk: true,
        });
      },
    );
    // Allow texProject effect to populate texProjectRef
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    const cmContent = container.querySelector(".cm-content") as HTMLElement;
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const file = new File([pngBytes], "diagram.png", { type: "image/png" });

    const dropEvent = new Event("drop", { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(dropEvent, "dataTransfer", {
      value: {
        items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
        files: [file],
        types: ["Files"],
      },
    });

    await act(async () => {
      cmContent.dispatchEvent(dropEvent);
      await new Promise((r) => setTimeout(r, 40));
    });

    expect(dropEvent.defaultPrevented).toBe(true);
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(ref.current!.getDoc()).toMatch(/\\includegraphics\[width=\\linewidth\]\{chapters\/\.assets\/image-[a-z0-9-]+\.png\}/);
  });

  it("does NOT intercept paste when clipboard has prose text alongside a fallback PNG", async () => {
    const { uploadSpy, ref, host: container } = await mountEditor("note.md", "# Title\n");
    const cmContent = container.querySelector(".cm-content") as HTMLElement;
    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "thumb.png", { type: "image/png" });

    await act(async () => {
      dispatchPaste(cmContent, file, "普通粘贴文字内容");
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(uploadSpy).not.toHaveBeenCalled();
    expect(ref.current!.getDoc()).toContain("普通粘贴文字内容");
  });

  it("blocks pasting into old doc A while openDoc(B) is already in flight (P0-01 reverse timing)", async () => {
    let releaseOpenB!: () => void;
    const openBStarted = new Promise<void>((r) => {
      const orig = r;
      void orig;
    });
    void openBStarted;
    let openBGate: Promise<void> | null = null;
    const { adapter, uploadSpy, ref, host: container } = await mountEditor(
      "a.md",
      "# Doc A\n\n",
      { "b.md": "# Doc B\n\nClean B content.\n" },
      (ad) => {
        const origOpen = ad.openDoc.bind(ad);
        ad.openDoc = async (wd, path) => {
          if (path === "b.md" && openBGate) await openBGate;
          return origOpen(wd, path);
        };
      },
    );
    const cmContent = container.querySelector(".cm-content") as HTMLElement;
    openBGate = new Promise<void>((resolve) => {
      releaseOpenB = resolve;
    });

    // Trigger switch to b.md (openDoc(b.md) is now in flight while A is still displayed).
    await act(async () => {
      root!.render(createElement(DocStudioView, { ref, adapter, workdir: "/w", file: "b.md" }));
      await new Promise((r) => setTimeout(r, 15));
    });

    // User attempts to paste into still-visible A while B is loading.
    await act(async () => {
      dispatchPaste(cmContent, new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "race.png", { type: "image/png" }));
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(uploadSpy).not.toHaveBeenCalled();

    // Now finish opening B and verify B mounted cleanly with no lost image insertion.
    await act(async () => {
      releaseOpenB();
      for (let i = 0; i < 30 && ref.current?.file !== "b.md"; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
    });
    expect(ref.current!.file).toBe("b.md");
    expect(ref.current!.getDoc()).toBe("# Doc B\n\nClean B content.\n");
  });

  it("drops stale upload anchor when returning to the same file path before upload resolves (P0-01 reload)", async () => {
    let resolveUpload!: (v: { relPath: string; workspaceRelPath: string; bytes: number; mimeType: string }) => void;
    let reloadedOnce = false;
    const { adapter, ref, host: container } = await mountEditor(
      "note.md",
      "# Old Version\n\n",
      { "other.md": "# Other\n" },
      (ad) => {
        const origOpen = ad.openDoc.bind(ad);
        ad.openDoc = async (wd, path) => {
          const payload = await origOpen(wd, path);
          if (path === "note.md" && reloadedOnce) {
            return { ...payload, content: "# Reloaded Fresh Content\n", updatedDocText: undefined };
          }
          return payload;
        };
        const origWatch = ad.watchSync.bind(ad);
        ad.watchSync = async (input) => {
          const st = await origWatch(input);
          if (input.file === "note.md" && reloadedOnce) {
            return { ...st, diskText: "# Reloaded Fresh Content\n", baselineText: "# Reloaded Fresh Content\n", hasExternalDiff: false };
          }
          return st;
        };
        ad.uploadAsset = async () =>
          new Promise((resolve) => {
            resolveUpload = resolve;
          });
      },
    );
    const cmContent = container.querySelector(".cm-content") as HTMLElement;

    // Start upload on initial mount of note.md.
    await act(async () => {
      dispatchPaste(cmContent, new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "old.png", { type: "image/png" }));
      await new Promise((r) => setTimeout(r, 30));
    });

    // Switch away to other.md and return to the same path note.md before the upload finishes.
    await act(async () => {
      root!.render(createElement(DocStudioView, { ref, adapter, workdir: "/w", file: "other.md" }));
    });
    for (let i = 0; i < 30 && ref.current?.file !== "other.md"; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
    }
    expect(ref.current!.file).toBe("other.md");

    reloadedOnce = true;
    await act(async () => {
      root!.render(createElement(DocStudioView, { ref, adapter, workdir: "/w", file: "note.md" }));
    });
    for (let i = 0; i < 30 && ref.current?.file !== "note.md"; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
    }
    expect(ref.current!.file).toBe("note.md");
    expect(ref.current!.getDoc()).toBe("# Reloaded Fresh Content\n");

    // Old upload now finishes — fileRef.current is "note.md" again, yet mountedDocGenRef/openSeqRef must block stale anchor injection.
    await act(async () => {
      resolveUpload({ relPath: ".assets/image-old.png", workspaceRelPath: ".assets/image-old.png", bytes: 4, mimeType: "image/png" });
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(ref.current!.getDoc()).toBe("# Reloaded Fresh Content\n");
  });

  it("waits for in-flight texProject discovery when pasting into a newly opened .tex subfile (P1-04)", async () => {
    let resolveTexProject!: (proj: {
      rootFile: string;
      projectFiles: string[];
      engine: "xelatex";
      availableEngines: ["xelatex"];
      hasLatexmk: boolean;
    }) => void;
    const { ref, host: container } = await mountEditor(
      "chapters/results.tex",
      "\\section{Results}\n",
      { "main.tex": "\\documentclass{article}\n\\input{chapters/results}\n" },
      (ad) => {
        ad.texProject = async () =>
          new Promise((resolve) => {
            resolveTexProject = resolve;
          });
      },
    );
    const cmContent = container.querySelector(".cm-content") as HTMLElement;

    // Paste immediately while texProject is still pending (upload finishes before texProject resolves).
    await act(async () => {
      dispatchPaste(cmContent, new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "fig.png", { type: "image/png" }));
      await new Promise((r) => setTimeout(r, 30));
      // Still waiting for texProject -> doc not prematurely mutated with wrong `.assets/...` path.
      expect(ref.current!.getDoc()).toBe("\\section{Results}\n");
      resolveTexProject({
        rootFile: "main.tex",
        projectFiles: ["main.tex", "chapters/results.tex"],
        engine: "xelatex",
        availableEngines: ["xelatex"],
        hasLatexmk: true,
      });
      await new Promise((r) => setTimeout(r, 40));
    });

    expect(ref.current!.getDoc()).toMatch(/\\includegraphics\[width=\\linewidth\]\{chapters\/\.assets\/image-[a-z0-9-]+\.png\}/);
  });
});
