import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mountStyles } from "./styles.js";

/** Minimal DOM stub: just enough for mountStyles to append / query / remove a <style>. */
function installDocumentStub(existing = false) {
  const head: { children: unknown[]; appendChild(el: unknown): void; querySelector(): unknown } = {
    children: [],
    appendChild(el) {
      head.children.push(el);
    },
    querySelector() {
      return existing ? { attrs: {} } : null;
    },
  };
  const createElement = () => {
    const el = {
      attrs: {} as Record<string, string>,
      textContent: "",
      setAttribute(key: string, value: string) {
        this.attrs[key] = value;
      },
      remove() {
        head.children = head.children.filter((child) => child !== el);
      },
    };
    return el;
  };
  (globalThis as { document: unknown }).document = { head, createElement };
  return head;
}

describe("client style mounting", () => {
  const g = globalThis as { __DS_DOC_STUDIO_CSS__?: string; document?: unknown };
  const originalCss = g.__DS_DOC_STUDIO_CSS__;
  const originalDocument = g.document;
  beforeEach(() => {
    g.__DS_DOC_STUDIO_CSS__ = ".ds-studio .ds-toolbar { display: flex; }";
  });
  afterEach(() => {
    g.__DS_DOC_STUDIO_CSS__ = originalCss;
    g.document = originalDocument;
  });

  it("installs <style data-plugin=\"dsh-doc-studio\"> inside apply() and removes it on dispose", () => {
    const head = installDocumentStub();
    let dispose: (() => void) | undefined;
    const ctx = { effect: (cb: () => () => void) => (dispose = cb(), () => {}) };
    mountStyles(ctx);
    expect(head.children).toHaveLength(1);
    const style = head.children[0] as { attrs: Record<string, string>; textContent: string };
    expect(style.attrs).toEqual({ "data-plugin": "dsh-doc-studio", "data-path": "src/client/typography.css" });
    expect(style.textContent).toContain(".ds-studio .ds-toolbar");
    dispose?.();
    expect(head.children).toHaveLength(0);
  });

  it("does not duplicate a stylesheet the renderer already installed, and tolerates no CSS", () => {
    const head = installDocumentStub(true);
    const ctx = { effect: (cb: () => () => void) => cb() };
    mountStyles(ctx);
    expect(head.children).toHaveLength(0);
    g.__DS_DOC_STUDIO_CSS__ = undefined;
    mountStyles(ctx);
    expect(head.children).toHaveLength(0);
  });
});
