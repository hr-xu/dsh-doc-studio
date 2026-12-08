/**
 * Stylesheet mounting that does not depend on host support for `meta.stylesheets`.
 *
 * The bundle also declares its CSS through `meta.stylesheets` (installed by newer renderers), but
 * the CSS is compiled into the JS bundle as `__DS_DOC_STUDIO_CSS__` as well and installed here as
 * `<style data-plugin="dsh-doc-studio">` inside `apply` + `ctx.effect`, so the editor is styled on
 * every host version and the element is removed when the plugin unloads.
 */
declare const __DS_DOC_STUDIO_CSS__: string | undefined;

const STYLE_PATH = "src/client/typography.css";

export function bundledCss(): string {
  const injected = (globalThis as { __DS_DOC_STUDIO_CSS__?: unknown }).__DS_DOC_STUDIO_CSS__;
  if (typeof injected === "string") return injected;
  return typeof __DS_DOC_STUDIO_CSS__ === "string" ? __DS_DOC_STUDIO_CSS__ : "";
}

export function mountStyles(ctx: { effect: (cb: () => () => void, label?: string) => () => void }): void {
  ctx.effect(() => {
    const css = bundledCss();
    if (!css || typeof document === "undefined") return () => {};
    // Already installed by the renderer's own stylesheet management → nothing to add.
    const existing = document.head.querySelector(`style[data-plugin="dsh-doc-studio"][data-path="${STYLE_PATH}"]`);
    if (existing) return () => {};
    const element = document.createElement("style");
    element.setAttribute("data-plugin", "dsh-doc-studio");
    element.setAttribute("data-path", STYLE_PATH);
    element.textContent = css;
    document.head.appendChild(element);
    return () => element.remove();
  }, "dsh-doc-studio: styles");
}
