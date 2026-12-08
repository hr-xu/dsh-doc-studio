/**
 * `.tex` enhanced-source mode: codemirror-lang-latex (highlight, \begin/\end
 * close & fold) + the SAME KaTeX widget as Markdown (math-preview.ts).
 *
 * Rendered while the cursor is outside: `$…$`, `$$…$$`, `\(…\)`, `\[…\]` and
 * the common math environments (equation/align/gather/…). The cursor line
 * always shows the LaTeX source.
 */
import { latex, latexLanguage } from "codemirror-lang-latex";
import { bracketMatching, codeFolding, foldGutter, HighlightStyle, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { defaultHighlightStyle } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { tags as t } from "@lezer/highlight";
import { mathPreview } from "./math-preview.js";

export const texHighlightStyle = HighlightStyle.define([
  { tag: t.keyword, class: "ds-tex-command" },
  { tag: t.controlKeyword, class: "ds-tex-env" },
  { tag: t.name, class: "ds-tex-name" },
  { tag: t.comment, class: "ds-tex-comment" },
  { tag: t.string, class: "ds-tex-string" },
  { tag: t.number, class: "ds-tex-number" },
  { tag: t.operator, class: "ds-tex-operator" },
  { tag: t.bracket, class: "ds-tex-bracket" },
  { tag: t.variableName, class: "ds-tex-arg" },
  { tag: t.labelName, class: "ds-tex-label" },
  { tag: t.function(t.variableName), class: "ds-tex-command" },
]);

/** Full `.tex` support: language + fold + brackets + shared math widget. */
export function texMode(): Extension {
  return [
    latex({
      enableLinting: false,
      enableTooltips: false,
      enableAutocomplete: false,
      autoCloseTags: true,
      autoCloseBrackets: false,
    }),
    foldGutter({ openText: "⌄", closedText: "›" }),
    codeFolding(),
    bracketMatching(),
    indentOnInput(),
    syntaxHighlighting(defaultHighlightStyle),
    syntaxHighlighting(texHighlightStyle),
    mathPreview({ kind: "tex" }),
  ];
}
