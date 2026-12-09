import { MARK_LABELS, type CommentThread, type ComposerPointer, type Mark } from "./types.js";

export interface PointerOptions {
  workdir: string;
  file: string;
  threads: CommentThread[];
  /** Highlighter marks of the document, sent as signals (not tasks). */
  marks?: readonly Mark[];
  revision?: string;
  intent?: "discuss" | "suggest";
  /** Optional compact mode. Omitted threads can be fetched by ID. */
  maxSummaries?: number;
}

function excerpt(text: string, limit: number): string {
  const chars = Array.from(text.trim().replace(/\s+/g, " "));
  return chars.length > limit ? `${chars.slice(0, limit).join("")}…` : chars.join("");
}

function threadLocation(thread: CommentThread): string {
  if (thread.orphaned) return " (原文位置已变化)";
  if (thread.scope === "file") return " (整篇文档)";
  const range = thread.resolvedRange;
  const isInsertion = thread.anchor?.exact === "";
  if (!range) return isInsertion ? " (插入点)" : "";
  const lines = range.startLine === range.endLine ? `L${range.startLine}` : `L${range.startLine}–L${range.endLine}`;
  return isInsertion ? ` (${lines} 插入点)` : ` (${lines})`;
}

export function buildPointerPrompt(options: PointerOptions): string {
  const { file, workdir, threads, marks = [], intent = "discuss", revision } = options;
  const lines = [intent === "suggest" ? "请根据以下批注提出修改建议，列出建议原文和替换文字，供我逐处审阅。" : "请阅读以下批注并逐条讨论，保留文档原文。", `文档：${file}`];
  if (intent === "suggest") lines.push('请在对应批注用 comments_reply 说明理由，并在回复末尾附上以下格式。original 必须是所引范围内唯一匹配的原文片段。', '```doc-studio-suggestion', '{"original":"原文片段","replacement":"建议文字"}', '```');
  if (workdir && !workdir.startsWith("playground:")) lines.push(`工作目录：${workdir}`);
  if (revision) lines.push(`审阅基线版本：${revision}`);
  lines.push("请先用 comments_list 获取这些讨论的最新原文、定位和完整回复。请保持批注状态，等我确认。", "");
  const limit = options.maxSummaries ?? threads.length;
  for (const [index, thread] of threads.entries()) {
    const label = `- \`${thread.id}\`${threadLocation(thread)}`;
    if (index >= limit) { lines.push(label); continue; }
    const [first, ...replies] = thread.messages;
    lines.push(`${label}: ${excerpt(first?.body ?? "", 400)}`);
    if (thread.anchor?.exact) {
      lines.push(`  原文：${excerpt(thread.anchor.exact, 240)}`);
    } else if (thread.anchor && thread.anchor.exact === "") {
      const before = excerpt(thread.anchor.prefix, 60);
      const after = excerpt(thread.anchor.suffix, 60);
      const locParts = [before ? `「${before}」之后` : "", after ? `「${after}」之前` : ""].filter(Boolean);
      if (locParts.length > 0) lines.push(`  插入位置：位于${locParts.join("、")}`);
    }
    for (const reply of replies) lines.push(`  ${reply.author} 回复：${excerpt(reply.body, 240)}`);
  }
  if (marks.length > 0 && intent !== "suggest") {
    lines.push("", "文中还有我用荧光笔做的标记（它们是信号，不是待办，不要逐条回复或处理）：", "先用 marks_list 获取这些标记的最新位置和完整原文。");
    const limitPerKind = { keep: 40, like: 30, note: 30 } as const;
    for (const kind of ["keep", "like", "note"] as const) {
      const group = marks.filter((m) => m.kind === kind && !m.orphaned).slice(0, limitPerKind[kind]);
      if (group.length === 0) continue;
      lines.push(`【${MARK_LABELS[kind]}】共 ${group.length} 处${kind === "keep" ? "——原文一字不改" : kind === "like" ? "——按这种风格写新内容" : "——保持这些细节准确"}`);
      for (const mark of group) {
        const range = mark.resolvedRange;
        const where = !range ? "" : range.startLine === range.endLine ? ` (L${range.startLine})` : ` (L${range.startLine}–L${range.endLine})`;
        lines.push(`- ${where} ${excerpt(mark.anchor.exact, 200)}${mark.note ? ` —— ${excerpt(mark.note, 200)}` : ""}`);
      }
    }
    const orphaned = marks.filter((m) => m.orphaned).length;
    if (orphaned > 0) lines.push(`（另有 ${orphaned} 处标记的原文位置已变化，以 marks_list 为准）`);
  }
  return lines.join("\n");
}

export function buildPointer(options: PointerOptions): ComposerPointer {
  return {
    text: buildPointerPrompt(options),
    summary: {
      label: options.marks?.length ? `批注 ×${options.threads.length} · 标记 ×${options.marks.length}` : `批注 ×${options.threads.length}`,
      title: options.file,
      detail: options.intent === "suggest" ? "生成修改建议" : "讨论批注",
      body: options.threads.map(thread => excerpt(thread.messages[0]?.body ?? "", 100)).join("\n"),
    },
  };
}
