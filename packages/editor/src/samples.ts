/**
 * High-quality sample documents and preset comments for the offline playground.
 */
import type { CommentThread, Mark, StorageMode } from "./types.js";

export const PLAYGROUND_WORKDIR = "playground://samples";

export const SAMPLE_MD_PATH = "docs/llm-retrieval-survey.md";
export const SAMPLE_TEX_PATH = "paper/intro.tex";

export const SAMPLE_MD = `# 大模型检索增强生成（RAG）调研报告

> 版本：v0.3 · 作者：研究组 · 日期：2026-11

## 1. 研究背景

检索增强生成（Retrieval-Augmented Generation, RAG）通过在生成前引入外部知识库，缓解大语言模型的幻觉与知识陈旧问题。给定查询 $q$，检索器从语料库 $\\mathcal{D}$ 中召回 top-$k$ 个文档片段，生成器以 $p(y \\mid q, z_1, \\dots, z_k)$ 为条件产出回答。

经典的检索-生成流水线可形式化为：

$$
\\mathrm{RAG}(q) = \\arg\\max_{y}\\; \\sum_{i=1}^{k} \\pi(z_i \\mid q)\\, p(y \\mid q, z_i)
$$

其中 $\\pi(z_i \\mid q)$ 为检索器给出的片段相关度。

## 2. 主流方案对比

| 方案 | 检索粒度 | 重排 | 优点 | 局限 |
| :--- | :--- | :---: | :--- | :--- |
| Naive RAG | chunk | ✗ | 实现简单 | 对多跳问题弱 |
| Advanced RAG | chunk + query rewrite | ✓ | 召回更稳 | 延迟上升 |
| Modular RAG | 任意 | ✓ | 可组合 | 工程复杂 |
| GraphRAG | 实体/关系 | ✓ | 适合全局问题 | 构图成本高 |

### 2.1 评估指标

- **忠实度（Faithfulness）**：回答是否被检索片段支持；
- **答案相关性**：回答是否切题；
- **上下文精度**：检索片段中相关部分的排序位置。

实验表明，当 chunk 大小从 512 增至 1024 token 时，忠实度提升约 ~~3.1%~~ **4.7%**，但延迟增加 18%。

## 3. 系统流程

\`\`\`mermaid
flowchart LR
  Q[用户查询] --> E[查询改写]
  E --> R[向量检索]
  R --> RR[重排]
  RR --> G[LLM 生成]
  G --> A[引用对齐]
\`\`\`

## 4. 开放问题

1. 多跳检索中的误差累积如何量化？
2. 如何在保证可追溯性的同时压缩上下文？

$$
\\text{Cost}(k) = \\alpha \\cdot k + \\beta \\cdot \\log |\\mathcal{D}|
$$

[^1]: 本报告中的数据均来自公开论文复现。
`;

export const SAMPLE_TEX = `% !TEX program = xelatex
\\documentclass[11pt]{article}
\\usepackage{amsmath, amssymb}
\\usepackage{booktabs}

\\begin{document}

\\section{Introduction}
Large language models exhibit emergent abilities once their parameter count
exceeds a critical scale \\cite{wei2022emergent}. However, the precise mechanism
remains debated \\cite{schaeffer2023mirage}. In this work we argue that the
apparent phase transition is an artifact of the metric, with the probability of
success following
\\begin{equation}
  p_{\\text{success}}(N) = \\frac{1}{1 + \\exp\\bigl(-\\beta (\\log N - \\log N_c)\\bigr)},
  \\label{eq:sigmoid}
\\end{equation}
where $N$ denotes the parameter count and $N_c$ the critical scale.

For multi-step tasks, the per-step accuracy $p$ composes as
\\begin{align}
  P_{\\text{chain}}(L) &= \\prod_{i=1}^{L} p_i \\approx p^{L}, \\\\
  \\mathbb{E}[L] &= \\sum_{l=1}^{\\infty} l \\cdot (1-p)^{l-1} p = \\frac{1}{p},
\\end{align}
which explains why long-horizon agents degrade so sharply.

\\subsection{Contributions}
Our contributions are threefold: (i) a metric-aware evaluation protocol,
(ii) a calibrated scaling law, and (iii) open-source tooling.

\\end{document}
`;

export const PRESET_THREADS: CommentThread[] = [
  {
    id: "c_01",
    file: SAMPLE_MD_PATH,
    scope: "selection",
    status: "open",
    anchor: {
      exact: "忠实度提升约 ~~3.1%~~ **4.7%**",
      prefix: "实验表明，当 chunk 大小从 512 增至 1024 token 时，",
      suffix: "，但延迟增加 18%。",
      hintStartOffset: 0,
      hintStartLine: 1,
    },
    messages: [
      { id: "m_01", author: "user", role: "human", body: "两处数字来源不一致，统一为复现实验的 4.7% 并补脚注。", createdAt: "2026-11-28T09:12:00Z" },
      { id: "m_02", author: "codex", role: "agent", body: "已删除旧值，脚注 [^1] 指向复现脚本 outputs/faithfulness.md。请复核。", createdAt: "2026-11-28T09:40:00Z" },
    ],
    updatedAt: "2026-11-28T09:40:00Z",
  },
  {
    id: "c_02",
    file: SAMPLE_MD_PATH,
    scope: "selection",
    status: "open",
    anchor: {
      exact: "对多跳问题弱",
      prefix: "| Naive RAG | chunk | ✗ | 实现简单 | ",
      suffix: " |",
      hintStartLine: 1,
    },
    messages: [{ id: "m_03", author: "user", role: "human", body: "补一句说明为什么弱：缺少中间结果记忆。", createdAt: "2026-11-29T02:20:00Z" }],
    updatedAt: "2026-11-29T02:20:00Z",
  },
  {
    id: "c_03",
    file: SAMPLE_TEX_PATH,
    scope: "selection",
    status: "open",
    anchor: {
      exact: "\\mathbb{E}[L] &= \\sum_{l=1}^{\\infty} l \\cdot (1-p)^{l-1} p = \\frac{1}{p},",
      prefix: "  P_{\\text{chain}}(L) &= \\prod_{i=1}^{L} p_i \\approx p^{L}, \\\\\n",
      suffix: "\n\\end{align}",
      hintStartLine: 1,
    },
    messages: [
      { id: "m_04", author: "user", role: "human", body: "这里假设每步独立且同分布，正文要明确写出该假设。", createdAt: "2026-11-29T05:02:00Z" },
      { id: "m_05", author: "claude-code", role: "agent", body: "已在前一句补充 i.i.d. 假设说明，请确认措辞。", createdAt: "2026-11-29T05:30:00Z" },
    ],
    updatedAt: "2026-11-29T05:30:00Z",
  },
  {
    id: "c_04",
    file: SAMPLE_TEX_PATH,
    scope: "file",
    status: "open",
    messages: [{ id: "m_06", author: "user", role: "human", body: "整体：Introduction 偏长，建议把贡献段移到独立小节。", createdAt: "2026-11-27T12:00:00Z" }],
    updatedAt: "2026-11-27T12:00:00Z",
  },
  {
    id: "c_05",
    file: SAMPLE_MD_PATH,
    scope: "selection",
    status: "open",
    orphaned: true,
    anchor: {
      exact: "这段原文已被外部 Agent 彻底改写，不再存在于当前文档。",
      prefix: "",
      suffix: "",
      hintStartLine: 40,
    },
    messages: [{ id: "m_07", author: "user", role: "human", body: "孤儿批注示例：锚定失败后不会被静默删除，请在顶部处理。", createdAt: "2026-11-30T01:10:00Z" }],
    updatedAt: "2026-11-30T01:10:00Z",
  },
];

export const SAMPLE_FILES = [SAMPLE_MD_PATH, SAMPLE_TEX_PATH];

export interface MockStore {
  docs: Map<string, { content: string; storageMode: StorageMode; hash: number }>;
  threads: CommentThread[];
  /** Highlighter marks (empty until the user adds some). */
  marks?: Mark[];
}

export function createMockStore(): MockStore {
  return {
    docs: new Map([
      [SAMPLE_MD_PATH, { content: SAMPLE_MD, storageMode: "sidecar", hash: 1 }],
      [SAMPLE_TEX_PATH, { content: SAMPLE_TEX, storageMode: "sidecar", hash: 1 }],
    ]),
    threads: structuredClone(PRESET_THREADS),
  };
}
