import { useMemo } from "react";
import { renderMarkdownHtml } from "./ReadOnlyView.js";

/** Small read-only markdown surface (markdown-it + KaTeX) used by the Cmd+K Ask bubble. */
export function MarkdownLite({ text }: { text: string }) {
  const html = useMemo(() => renderMarkdownHtml(text), [text]);
  return <div className="ds-readonly ds-readonly-inline" dangerouslySetInnerHTML={{ __html: html }} />;
}
