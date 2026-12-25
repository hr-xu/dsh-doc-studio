// @vitest-environment jsdom
import { describe, expect, it, vi, afterEach } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  buildFileTree,
  buildMultiFilePointer,
  createMockAdapter,
  DocStudioView,
  isRailOverlay,
  RAIL_DOCK_MIN_WIDTH,
  sortWatchedItems,
  type WatchedItemStatus,
} from "../src/index.js";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom polyfills for CodeMirror 6 + DocStudioView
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

const mounts: Array<{ root: Root; container: HTMLDivElement }> = [];

function renderView(element: ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  mounts.push({ root, container });
  act(() => {
    root.render(element);
  });
  return { root, container };
}

afterEach(() => {
  while (mounts.length > 0) {
    const m = mounts.pop()!;
    act(() => m.root.unmount());
    m.container.remove();
  }
  localStorage.clear();
});

describe("Laptop-first overlay drawer & Workbench helpers", () => {
  it("treats rails as floating overlay on laptop screens (< 1040px) and unless explicitly pinned on wide screens", () => {
    expect(RAIL_DOCK_MIN_WIDTH).toBe(1040);
    expect(isRailOverlay(760, false)).toBe(true);
    expect(isRailOverlay(960, true)).toBe(true);
    expect(isRailOverlay(1200, false)).toBe(true);
    expect(isRailOverlay(1200, true)).toBe(false);
    expect(isRailOverlay(0, false)).toBe(false);
  });

  it("builds sorted file trees and prioritizes conflict > diff > new > comments > handled > clean", () => {
    const tree = buildFileTree(["z.md", "paper/b.tex", "paper/a.tex", "notes/intro.md"]);
    expect(tree.children.map((c) => `${c.kind}:${c.name}`)).toEqual(["dir:notes", "dir:paper", "file:z.md"]);
    expect(tree.fileCount).toBe(4);

    const items: WatchedItemStatus[] = [
      { file: "clean.md", source: "file", exists: true, hasExternalDiff: false, hasConflict: false, isNew: false, openCommentCount: 0, aiHandledCount: 0, actionableMarkCount: 0 },
      { file: "comment.md", source: "file", exists: true, hasExternalDiff: false, hasConflict: false, isNew: false, openCommentCount: 2, aiHandledCount: 0, actionableMarkCount: 0 },
      { file: "diff.md", source: "file", exists: true, hasExternalDiff: true, hasConflict: false, isNew: false, openCommentCount: 0, aiHandledCount: 0, actionableMarkCount: 0 },
      { file: "conflict.md", source: "file", exists: true, hasExternalDiff: true, hasConflict: true, isNew: false, openCommentCount: 0, aiHandledCount: 0, actionableMarkCount: 0 },
      { file: "new.md", source: "dir", sourceDir: "docs", exists: true, hasExternalDiff: false, hasConflict: false, isNew: true, openCommentCount: 0, aiHandledCount: 0, actionableMarkCount: 0 },
    ];
    expect(sortWatchedItems(items).map((i) => i.file)).toEqual([
      "conflict.md",
      "diff.md",
      "new.md",
      "comment.md",
      "clean.md",
    ]);

    const pointer = buildMultiFilePointer("/tmp/ws", items);
    expect(pointer).not.toBeNull();
    expect(pointer!.text).toContain("comment.md");
    expect(pointer!.text).toContain("2 条未解决批注");
  });
});

describe("DocStudioView performance, workbench page & explicit watch integration", () => {
  it("does NOT eagerly call historyList(100) on initial document open when history panel is closed", async () => {
    const adapter = createMockAdapter(undefined, 0);
    const historySpy = vi.spyOn(adapter, "historyList");

    renderView(createElement(DocStudioView, { adapter, workdir: "mock", file: "docs/llm-retrieval-survey.md" }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(historySpy).not.toHaveBeenCalled();
  });

  it("renders full-page Workbench when workbenchMode='page' and opens selected file in-place", async () => {
    const adapter = createMockAdapter(undefined, 0);
    const { container } = renderView(
      createElement(DocStudioView, { adapter, workdir: "mock", workbenchMode: "page" }),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(container.querySelector(".ds-workbench-page")).not.toBeNull();
    const fileRows = container.querySelectorAll(".ds-wb-file-row");
    expect(fileRows.length).toBeGreaterThan(0);

    await act(async () => {
      (fileRows[0] as HTMLElement).click();
      await new Promise((r) => setTimeout(r, 30));
    });

    // Transitions smoothly into the active document editor inside the same tab
    expect(container.querySelector(".ds-workbench-page")).toBeNull();
    expect(container.querySelector(".ds-toolbar")).not.toBeNull();
  });

  it("toggles explicit watch state from the toolbar button and persists it in the watchlist", async () => {
    const adapter = createMockAdapter(undefined, 0);
    const { container } = renderView(createElement(DocStudioView, { adapter, workdir: "mock", file: "docs/llm-retrieval-survey.md" }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    const watchBtn = container.querySelector<HTMLButtonElement>(".ds-watch-toggle");
    expect(watchBtn).not.toBeNull();
    expect(watchBtn!.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      watchBtn!.click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(watchBtn!.getAttribute("aria-pressed")).toBe("true");
    const st = await adapter.watchlistStatus!("mock");
    expect(st.manifest.files).toEqual(["docs/llm-retrieval-survey.md"]);

    await act(async () => {
      watchBtn!.click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(watchBtn!.getAttribute("aria-pressed")).toBe("false");
    const stAfter = await adapter.watchlistStatus!("mock");
    expect(stAfter.manifest.files).toEqual([]);
  });

  it("defers background sync while visible={false} and reconciles once visible={true}", async () => {
    const adapter = createMockAdapter(undefined, 0);
    const watchSyncSpy = vi.spyOn(adapter, "watchSync");

    const { root } = renderView(createElement(DocStudioView, { adapter, workdir: "mock", file: "docs/llm-retrieval-survey.md", visible: true }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    watchSyncSpy.mockClear();

    // Hide the tab via DSH `tab.visible = false`
    act(() => {
      root.render(createElement(DocStudioView, { adapter, workdir: "mock", file: "docs/llm-retrieval-survey.md", visible: false }));
    });

    // External change arrives while hidden -> no immediate review sync applied
    act(() => {
      adapter.simulateExternalChange("docs/llm-retrieval-survey.md", (d) => `${d}\nEdited while hidden.\n`);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(watchSyncSpy).not.toHaveBeenCalled();

    // Return tab to foreground -> reconciles on next frame
    act(() => {
      root.render(createElement(DocStudioView, { adapter, workdir: "mock", file: "docs/llm-retrieval-survey.md", visible: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    // The mock adapter sends non-compact sync events so applySync applies directly without extra watchSync fetch
    expect(document.body.textContent).toContain("外部变更");
  });

  it("P0-1: reports onFileChange on in-tab switch and returns to original file when navRevision increments", async () => {
    const adapter = createMockAdapter(undefined, 0);
    const onFileChange = vi.fn();
    const { root, container } = renderView(
      createElement(DocStudioView, {
        adapter,
        workdir: "mock",
        file: "docs/llm-retrieval-survey.md",
        navRevision: 1,
        onFileChange,
      }),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(onFileChange).toHaveBeenLastCalledWith("docs/llm-retrieval-survey.md");

    // Open left drawer and switch in-place to paper/intro.tex
    const wbBtn = container.querySelector<HTMLButtonElement>(".ds-wb-trigger")!;
    await act(async () => {
      wbBtn.click();
      await new Promise((r) => setTimeout(r, 30));
    });
    const texRow = [...container.querySelectorAll<HTMLElement>(".ds-wb-file-row")].find((el) =>
      el.textContent?.includes("intro.tex"),
    );
    expect(texRow).toBeDefined();
    await act(async () => {
      texRow!.click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(onFileChange).toHaveBeenLastCalledWith("paper/intro.tex");

    // Simulate user clicking the original file again in DSH file tree -> navRevision increments
    act(() => {
      root.render(
        createElement(DocStudioView, {
          adapter,
          workdir: "mock",
          file: "docs/llm-retrieval-survey.md",
          navRevision: 2,
          onFileChange,
        }),
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(onFileChange).toHaveBeenLastCalledWith("docs/llm-retrieval-survey.md");
  });

  it("P1: closes only one floating drawer per Esc press, preserves drawers on cross-click & non-collapsed drag selection", async () => {
    const adapter = createMockAdapter(undefined, 0);
    const { container } = renderView(
      createElement(DocStudioView, { adapter, workdir: "mock", file: "docs/llm-retrieval-survey.md" }),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    // Open BOTH left workbench drawer and right comment rail (bodyWidth defaults to 1200, both unpinned overlay)
    const wbBtn = container.querySelector<HTMLButtonElement>(".ds-wb-trigger")!;
    const railBtn = container.querySelector<HTMLButtonElement>(".ds-rail-toggle")!;
    await act(async () => {
      wbBtn.click();
      railBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(container.querySelector(".ds-workbench-drawer")).not.toBeNull();
    expect(container.querySelector(".ds-rail")).not.toBeNull();

    // Clicking inside left workbench must NOT close right rail
    await act(async () => {
      container.querySelector<HTMLElement>(".ds-wb-head")!.click();
    });
    expect(container.querySelector(".ds-workbench-drawer")).not.toBeNull();
    expect(container.querySelector(".ds-rail")).not.toBeNull();

    // Real drag-selection on editor (mousedown -> moved click) must NOT close floating drawers
    const editorPane = container.querySelector<HTMLElement>(".ds-editor-pane")!;
    const getSelSpy = vi.spyOn(window, "getSelection").mockReturnValue({ isCollapsed: false } as Selection);
    await act(async () => {
      editorPane.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 100, clientY: 100 }));
      editorPane.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 180, clientY: 100 }));
    });
    expect(container.querySelector(".ds-rail")).not.toBeNull();
    expect(container.querySelector(".ds-workbench-drawer")).not.toBeNull();

    // First Esc closes ONLY the right drawer; left workbench drawer remains open
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector(".ds-rail")).toBeNull();
    expect(container.querySelector(".ds-workbench-drawer")).not.toBeNull();

    // R-2: Subsequent plain click (zero drag movement) cleanly closes the remaining drawer even if selection was still non-collapsed
    await act(async () => {
      editorPane.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 200, clientY: 100 }));
      editorPane.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 200, clientY: 100 }));
    });
    getSelSpy.mockRestore();
    expect(container.querySelector(".ds-workbench-drawer")).toBeNull();
  });
});
