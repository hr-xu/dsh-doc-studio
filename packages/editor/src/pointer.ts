import type { CommentThread, ComposerPointer } from "./types.js";

export interface PointerOptions {
  workdir: string;
  file: string;
  threads: CommentThread[];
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
  if (!range) return "";
  return range.startLine === range.endLine ? ` (L${range.startLine})` : ` (L${range.startLine}–L${range.endLine})`;
}

export function buildPointerPrompt(options: PointerOptions): string {
  const { file, workdir, threads, intent = "discuss", revision } = options;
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
    if (thread.anchor?.exact) lines.push(`  原文：${excerpt(thread.anchor.exact, 240)}`);
    for (const reply of replies) lines.push(`  ${reply.author} 回复：${excerpt(reply.body, 240)}`);
  }
  return lines.join("\n");
}

export function buildPointer(options: PointerOptions): ComposerPointer {
  return {
    text: buildPointerPrompt(options),
    summary: {
      label: `批注 ×${options.threads.length}`,
      title: options.file,
      detail: options.intent === "suggest" ? "生成修改建议" : "讨论批注",
      body: options.threads.map(thread => excerpt(thread.messages[0]?.body ?? "", 100)).join("\n"),
    },
  };
}
