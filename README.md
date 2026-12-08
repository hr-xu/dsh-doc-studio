# dsh-doc-studio

**DeepSeek Harness（DSH）原生「左对话、右文档」本地 Markdown & LaTeX 人机审阅精修插件**。

以纯本地 `.md` / `.tex` 文件为唯一真相源（100% 字节级无损保存、零额外 Git Diff 噪音），提供单核 CodeMirror 6 双格式舒适编辑、抗 AI 改写的模糊锚定划词批注（Sidecar / Inline 双存储可无损互迁）、外部 Agent 改动红绿 Inline Diff 安全网（含逐块 Reject 回写磁盘闭环），以及复用宿主 `ctx.llm.stream` / BYOK 的轻量 `Cmd+K` 选区精修与局部提问。

---

## 核心特性（Step 0 → M3 已全量落地，M4 荧光笔标记为预览功能）

1. **单核 CodeMirror 6 双格式编辑与阅读（`packages/editor`）**
   - `.md` 支持 **Live Preview / Source / Read（只读精排版）** 三态 `Compartment` 无闪烁切换，内置 KaTeX 公式与 Mermaid 图表渲染。
   - `.tex` 集成 `codemirror-lang-latex` + 共用 KaTeX 公式预览 Widget，内置**公式防吞文保护**（未闭合 `$` 不跨行吞文）。
   - 右侧 `CommentRail` 采用贪心防重叠算法实时对齐划词锚点，支持一键勾选多条批注生成精简指针指令注入左侧 DSH Composer（`inputActions.insertQuote`）。
2. **三层模糊锚定与双存储批注（`packages/core/comments`）**
   - `FuzzyAnchorEngine`：L1 `prefix+exact+suffix` 精确消歧 → L2 `approx-string-match` 18% 容错近似匹配 → L3 孤儿降级（绝不静默丢弃批注）。
   - **Sidecar 模式（默认）**：存于 `<workdir>/.ds-comments/<rel>.json`，正文 0 侵入。
   - **Inline 模式（可选对比）**：仅在目标段落正上方插入独立整行块注释（硬避让代码围栏与 `.tex` 的 `verbatim`/`lstlisting`/`minted` 环境，严禁句中 `%`），支持一键双向字节级无损迁移。
3. **外部变更红绿 Inline Diff 安全网（`packages/core/sync` + `merge-diff.ts`）**
   - `DocSyncEngine` 6 步管道：`chokidar` 父目录监听（耐 `.tmp` + `rename` 原子替换）→ 180ms/900ms 防抖 → `ENOENT` 退避重读 → SHA-256 基线对比 → `recentSelfWriteHashes` 1.5s TTL 自写回声过滤 → `node-diff3` 人类未保存脏编辑三方合并与冲突裁决横幅。
   - `@codemirror/merge` `unifiedMergeView`：逐块或全量 Accept / Reject，**点击 Reject 立即原子回写磁盘并更新基线**；通过 `/api/doc-studio/events` 6 秒优雅轮转 SSE（150ms 带 `lastEventId` 无感续连）实时同步文件改动与外部 MCP 批注回复。
4. **轻量 Cursor 风格 `Cmd+K` 选区精修与局部提问（`inline-edit` + `cmd-k.ts`）**
   - 选中文字后点「提问」或「改写」，也可以按 `Cmd+K`。弹窗将本次指令、选区及前后各最多 30 行作为一次模型请求发送，点面板右上的模型下拉框，可从宿主提供的模型中选一个。提问和改写共用这一选择，在当前客户端记住；选「跟随宿主」即可恢复自动选择。
     - **`Edit`**：自动注入前后 30 行只读上下文与 `.tex`（保护 `\cite{}`/`\label{}`/`\ref{}`）格式约束，流式剥离 `<replacement>` 标签并按 60ms 节流直进 `unifiedMergeView`；`Cmd+Enter` 落盘确认，`Esc` 立即中断流并字节级零残留回滚。
     - **`Ask`**：气泡内实时渲染 Markdown + KaTeX 回答，支持复制、插入选区下方或存为批注，零正文与会话污染。
   - 批注栏的「与 AI 讨论」把选定的讨论加入当前聊天输入框，发送后由当前对话的助手处理。气泡图标开关批注栏，数字是未解决讨论数。「整篇批注」记录针对整份文档的意见，无需划词。
   - 默认复用宿主 `ctx.llm.stream`（含首包瞬态错误自动重试），无宿主模型时自动回退 Host 侧 BYOK OpenAI-Compatible 流式客户端（支持环境变量 `DSH_SECRET_DOC_STUDIO_API_KEY` / `DSH_DOC_STUDIO_API_KEY`）。
5. **荧光笔标记（marks）：给 AI 的偏好与保护信号**
   - 选中文字后点胶囊里的「标记」，或直接按 `⌘⇧1 / 2 / 3`：**保留**（实线下划线，原文一字不改）、**佳作**（荧光底色，喜欢的写法，新内容照此风格）、**留意**（虚线下划线，在意的细节，保持准确）。每个标记可附一句理由，这是给 AI 最有价值的提示。
   - 标记是文本的属性，不是待办：不进批注栏、没有"已解决"，工具栏上的图例显示各类数量，点图例可隐藏/显示。
   - 存储在同一 sidecar 文件的 `marks` 字段（Inline 批注模式下也存 sidecar，正文依旧零侵入），锚点与批注共用模糊重定位引擎，改稿后自动跟随，找不到的进入"失联"而不丢失。
   - 改稿后，唯一匹配的原句会自动跟随。近似匹配或重复出现会列入「待定位」，可对照候选文字确认关联，也可以手动重选。最初标记的引文会保留。另存为新文件后，可在「更多」里选择「从上一版带入荧光笔标记」。
   - **AI 能看到标记**的三条通道：`Cmd+K` 改写/提问自动附带窗口内的标记及对应规则；「与 AI 讨论」的指针里按类别列出标记；外部 Agent（Codex / Claude Code）通过 `marks_list` 工具读取，`doc-review` 技能里写明了 `keep` 要求原样保留。试用版通过提示词传递这一要求，写入前由用户审阅候选修改。


---

## 快速开始

安装 Git、Node.js 24 和 pnpm 11，然后运行：

```bash
git clone https://github.com/hr-xu/dsh-doc-studio.git
cd dsh-doc-studio
pnpm install --frozen-lockfile
```

### 1. 启动独立本地交互预览台（无需挂载宿主即可体验全功能）

```bash
pnpm playground:dev
```

预览台内置学术 `.md` 与论文 `.tex` 样稿，顶栏提供 **「⚡ 模拟 Agent 改稿 + 回评」**、**「⚡ 模拟并发冲突」**、**「✨ 选中示例句并打开 Cmd+K」** 以及亮/暗主题与插入左侧 Composer 预览弹窗。

### 2. 运行全量类型检查、单测与插件打包

```bash
pnpm typecheck   # 校验 core / editor / playground / host / client 全部 TS 工程
pnpm test        # 运行全部自动化测试
pnpm build       # 构建 packages + dist/host/index.js + client.js (__ModuleLoader__ 门禁校验)
```

### 3. 接入外部 Codex CLI / Claude Code（独立 stdio MCP）

先构建一次核心包（`pnpm --filter @dsh-doc-studio/core build`），随后将 `./bin/dsh-doc-studio-mcp.mjs` 注册为 stdio MCP Server：

```json
{
  "mcpServers": {
    "dsh-doc-studio": {
      "command": "node",
      "args": [
        "/path/to/dsh-doc-studio/bin/dsh-doc-studio-mcp.mjs",
        "--workdir",
        "/path/to/your/paper-or-docs"
      ]
    }
  }
}
```

暴露 5 个严格扁平 JSON Schema 工具：`comments_list`、`comments_reply`、`comments_resolve`、`comments_add`、`marks_list`（配套审稿行为规范见 `skills/doc-review/SKILL.md`）。

### 4. 安装到 DS Harness

运行 `pnpm build` 后，在 DSH 的「Plugins → 安装插件」中选择仓库内的 `release/dsh-doc-studio-0.1.7-marks.1.tgz`，或选择解包目录 `release/dsh-doc-studio/`。

点击 Markdown 文件使用宿主的预览。需要审阅时，在文件菜单中选择 **「用 Doc Studio 审阅」**，该文档会在独立的编辑标签中打开。

---

## 架构与契约文档

- 架构设计方案：[docs/architecture.md](./docs/architecture.md)
- 上游契约锁定总表：[docs/STEP0-CONTRACT.md](./docs/STEP0-CONTRACT.md)
- Host 侧源码级契约：[docs/STEP0-HOST-CONTRACT.md](./docs/STEP0-HOST-CONTRACT.md)
- Client 侧源码级契约：[docs/STEP0-CLIENT-CONTRACT.md](./docs/STEP0-CLIENT-CONTRACT.md)
