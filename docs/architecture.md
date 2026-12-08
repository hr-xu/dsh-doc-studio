# DS Harness 本地 Markdown & LaTeX 人机审阅精修插件（暂定名：`dsh-doc-studio`）架构设计文档

> **文档状态**：v1.0（方案定稿，待 Step 0 实机接口核验后进入 M1 开发）  
> **目标读者**：接手实现本项目的 Coding Agent（Claude Code / Codex / DS Harness Bot）与项目负责人  
> **核心定位**：作为 DeepSeek Harness（DSH）的独立原生插件，在「左对话、右文档」原生侧栏中提供本地 Markdown（含 LaTeX 公式）与 `.tex` 源码的舒适编辑、Notion/飞书级划词批注、外部 Agent 变更红绿 Inline Diff 审阅与轻量 `Cmd+K` 内联改写能力。

---

## 1. 项目背景与产品动机

### 1.1 用户的真实工作流与核心痛点
本项目源于高频使用本地 AI 工具链（**DS Harness 本地桌面端 `DeepSeek Harness.app`**、**Claude Code**、**Codex**）进行技术文档编写、调研整理与**学术论文撰写/修改**时的四个核心痛点：

1. **云文档 + MCP 路线摩擦大且不稳定**：
   - 本地 Markdown 是纯文本流，飞书/钉钉文档底层是复杂网状 Block 结构，经 MCP 转换时复杂表格、嵌套列表、数学公式和 Mermaid 极易失真。
   - 相对路径图片、本地 `.bib` 参考文献、代码仓库资产难以无痛同步；且企业鉴权繁琐、大文档易触发 QPS 限流，缺乏三方合并导致人机并发修改时极易覆盖。
   - **共识**：深度思考、论文写作与 AI 高频迭代应留在本地纯文本（`.md` / `.tex`），云文档仅作最终单向发布展示面。
2. **本地编辑器缺少“划词批注 → AI 定点回改”闭环**：
   - 传统本地编辑器（Typora、MarkText 等）不支持在线文档（Notion/飞书/Google Docs）的右侧气泡批注流。
   - AI 在本地写好长文后，用户只能手动复制片段回对话框，或手工发明 `[]` 等土标记写评语，既不直观又易遗漏上下文。
3. **纯对话框 Agent 模式在精细写作（如改论文）时存在副作用**：
   - 学术论文与高精度技术文档修改需要极强的人类掌控感；对话式 Agent 容易“用力过猛”大改上下文、破坏 `\cite{}`/`\label{}` 或改动未提及段落。
   - 用户极度需要两种互补的安全网：
     - **外部变更红绿 Inline Diff（参考 Nimbalyst）**：无论哪个外部 Agent 修改了本地文件，编辑器不静默覆写，而是标出红删绿增，由人类逐块 `Accept / Reject`。
     - **轻量 `Cmd+K` 选中即改/局部提问（参考 Cursor）**：锁定选区、单轮极速改写并直接进入红绿 Diff 审阅。
4. **双格式兼顾与低维护诉求**：
   - 写作与论文场景同时覆盖 **Markdown（含 LaTeX 公式）** 和 **`.tex` 源文件**。
   - 作为小型/个人主导开发项目，**最高工程红线是严控自研复杂度与 Bug 面**——最大化复用成熟 MIT/Apache 开源轮子，不造重型轮子、不陷入富文本树级 Diff 维护泥潭。

### 1.2 核心设计原则（实现 Agent 必须严格遵守）

1. **绝不重造 AI 大脑（Harness-First）**：
   - 本插件**不内置**多步工具调用或复杂 Agent 编排循环。
   - 主协作能力必须优先做到与 **DS Harness 当前对话/Bot**、**Codex**、**Claude Code** 无缝协同。
   - `Cmd+K` 刻意做薄为单轮、严格限定选区的快速补全/问答，优先复用宿主 DSH 已配好的模型通道，仅提供极简 BYOK 兜底。
2. **纯本地文件为唯一真相源（Single Source of Truth）**：
   - 直接读写本地工作区 `.md` / `.tex` 文件，不引入私有数据库格式，保证 100% 字节级无损保存、零额外 Git Diff 噪音，天然兼容 Git、Pandoc、Zotero 与本地 LaTeX 工具链。
3. **外部改动永不静默吞掉**：
   - 任何外部工具对已打开文件的修改，均与“上次人类确认的基线（Baseline）”对比，以红绿 Inline Diff 呈现；用户点 Reject 后必须回写磁盘保持状态一致。
4. **干净解耦的插件架构**：
   - 作为独立 DSH 插件（Host + Web Client + Bundled Skill + 薄层 MCP Server）安装，**绝不修改 DSH 核心源码或直接改写运行期 profile 配置文件**。
   - 将编辑器内核、批注引擎与 Diff 状态机抽为与宿主无关的独立模块，未来可低成本包装为独立 CLI Web 工具或 Tauri 桌面端。

### 1.3 明确的非目标（Non-Goals）
- 不做云端账号、云同步或多人实时协同（CRDT）。
- 不做项目级全仓库代码重构 Agent。
- 不做 ProseMirror 全文档树级 Tracked Changes 引擎。
- 一期不强行适配已脱离 `@deepseek-ai/dsh-web-app` 的独立版 `DS Bot.app` 前端 UI（但后端 `CommentService` 与 MCP Server 天然可复用）。

---

## 2. 总体架构与模块划分

### 2.1 系统架构总览

```text
┌────────────────────────────────────────────────────────────────────────────┐
│              DeepSeek Harness Desktop / Web GUI（原生同源界面）               │
│                                                                            │
│  ┌──────────────────────────┐    ┌──────────────────────────────────────┐  │
│  │   左侧：DSH 原生对话区      │    │   右侧：DSH 原生侧栏 Tab (Doc Studio)  │  │
│  │  (Session / DS Bot 聊天)  │◄───┼──  [勾选批注 → 插入 Composer / 直发]   │  │
│  │                          │    │                                      │  │
│  │  • 接收精简批注指针指令      │    │  ┌────────────────────┐ ┌──────────┐│  │
│  │  • 调用插件工具/MCP改文件   │    │  │ 单核 CodeMirror 6  │ │ 右侧浮动  ││  │
│  │                          │    │  │ • .md Live Preview │ │ Comment  ││  │
│  └────────────┬─────────────┘    │  │ • .tex 语法+KaTeX  │ │ 批注卡片  ││  │
│               │                  │  │ • unifiedMergeView │ │ (防重叠)  ││  │
│               │                  │  │ • Cmd+K Tooltip    │ └──────────┘│  │
│               │                  │  └─────────┬──────────┘             │  │
│               │                  └────────────┼────────────────────────┘  │
└───────────────┼───────────────────────────────┼────────────────────────────┘
                │                               │ 同源 HTTP + 短轮转 SSE
                │ ctx.tools / ctx.skills        │ (/api/doc-studio/*)
                ▼                               ▼
┌────────────────────────────────────────────────────────────────────────────┐
│                   DSH Host 独立插件 (dsh-doc-studio)                        │
│                                                                            │
│  ┌────────────────────┐  ┌─────────────────────────┐  ┌─────────────────┐  │
│  │ DocSyncEngine      │  │ CommentService          │  │ InlineEditProxy │  │
│  │ • chokidar 目录监听 │  │ • FuzzyAnchorEngine     │  │ • ctx.llm.stream│  │
│  │ • Baseline SHA-256 │  │   (approx-string-match) │  │ • 可选 BYOK SSE │  │
│  │ • Self-write TTL   │  │ • CommentStorageAdapter │  │   (fetch+SSE)   │  │
│  │ • node-diff3 保护   │  │   ├─ SidecarJson (默认) │  └─────────────────┘  │
│  └─────────┬──────────┘  │   └─ InlineBlock (可选)  │                       │
│            │             └────────────┬────────────┘                       │
└────────────┼──────────────────────────┼────────────────────────────────────┘
             │                          │ 复用同一 CommentService
             ▼                          ▼
   ┌───────────────────┐     ┌─────────────────────────────────────┐
   │ 本地工作区磁盘文件   │◄───►│ 独立薄层 MCP Server + SKILL.md       │
   │ *.md / *.tex      │     │ (stdio / loopback HTTP)             │
   │ .ds-comments/*.json│    │ 供外部 Codex / Claude Code 无缝直连   │
   └───────────────────┘     └─────────────────────────────────────┘
```

### 2.2 推荐项目目录结构
建议按独立插件仓库组织（置于 `<workspace>/plugins/dsh-doc-studio` 或独立 git 仓库后通过 `dsh plugin add` 挂载）：

```text
dsh-doc-studio/
├── package.json                  # DSH 插件清单（@deepseek-ai/* 全部在 peerDependencies: "*"）
├── cordis.patch.yml              # 插件 bundle 挂载声明（如需要）
├── plugin.js                     # 懒加载 Host 入口（仅导出 name/inject，apply 动态 import）
├── scripts/
│   └── build-client.mjs          # 打包 client.js（CJS + __ModuleLoader__ 包装，外部化 react 等）
├── packages/
│   ├── core/                     # 纯 Node/TS 无宿主依赖核心（供 DSH Host 与外部 MCP 共用）
│   │   ├── sync/                 # DocSyncEngine: chokidar, Baseline Hash, Self-write TTL, diff3
│   │   ├── comments/
│   │   │   ├── schema.ts         # CommentThread / TextQuoteAnchor / zod 校验
│   │   │   ├── anchor.ts         # FuzzyAnchorEngine (approx-string-match 三层回退)
│   │   │   ├── service.ts        # CommentService (含 Sidecar <-> Inline 迁移)
│   │   │   └── adapters/
│   │   │       ├── sidecar.ts    # 默认：.ds-comments/<rel>.json
│   │   │       └── inline.ts     # 可选对比：.md HTML 块注释 / .tex % 块注释
│   │   └── inline-edit/
│   │       ├── prompts.ts        # .md / .tex 局部替换 & Ask 系统提示词
│   │       └── byok-client.ts    # 可选 BYOK OpenAI-Compatible (fetch + eventsource-parser)
│   └── editor/                   # 纯前端单核 CM6 编辑器组件包（未来可独立嵌入 CLI/Tauri）
│       ├── extensions/
│       │   ├── md-live-preview.ts# Markdown Live Preview 装饰器 + KaTeX + Mermaid
│       │   ├── tex-mode.ts       # codemirror-lang-latex + 复用 KaTeX 行内公式 Widget
│       │   ├── comments.ts       # StateField + Decoration.mark + coordsAtPos 坐标同步
│       │   ├── merge-diff.ts     # @codemirror/merge unifiedMergeView + Compartment 切换
│       │   └── cmd-k.ts          # showTooltip 浮层 + Edit 流式进 Diff / Ask 气泡
│       ├── components/
│       │   ├── DocStudioView.tsx # 顶栏、模式切换（Live/Source/Read）、Diff 审阅条
│       │   ├── CommentRail.tsx   # 右侧浮动卡片 + 30 行贪心防重叠排版器
│       │   └── ReadOnlyView.tsx  # 可选只读精排版视图（markdown-it + katex）
│       └── styles/
│           └── typography.css    # CJK 排版优化、红绿 Diff、批注气泡视觉 token
├── src/
│   ├── host/
│   │   ├── index.ts              # 注册 HTTP/SSE API、ctx.tools、ctx.skills、InlineEdit 路由
│   │   ├── routes.ts             # /api/doc-studio/* REST + 6s 轮转 SSE
│   │   ├── tools.ts              # 4 个原子工具定义（扁平 JSON Schema）
│   │   └── llm-bridge.ts         # 封装 ctx.llm.stream()（过滤 local-* 路由 + 轻量重试）
│   └── client/
│       ├── index.ts              # 注册 sidebarRightTabs + sidebar.right.pane.tab
│       └── composer-bridge.ts    # 左侧 Composer 注入桥接（含 conversation.input.left 兜底）
├── bin/
│   └── dsh-doc-studio-mcp.mjs    # 面向外部 Codex / Claude Code 的零噪音 stdio MCP 入口
└── skills/
    └── doc-review/
        └── SKILL.md              # 供 DSH Bot、Codex、Claude Code 复用的统一审阅行为规范
```

---

## 3. 核心技术选型与成熟库清单

### 3.1 为什么选择「单核 CodeMirror 6（Obsidian Live Preview 路线）」
经过对 Tiptap v3、Milkdown/Crepe、BlockNote、MDXEditor 与 CodeMirror 6 的横向评估，确定**单核 CodeMirror 6** 为本项目唯一首选内核，核心依据如下：

1. **100% 字节级无损（AI & Git 友好度满格）**：
   - ProseMirror 系编辑器（Tiptap / Milkdown）在打开与保存时必须经过 `Markdown → AST → ProseMirror Doc → Markdown` 往返序列化，极易改动未编辑行的空行、列表符、表格转义、Frontmatter，制造大面积 Git Diff 并破坏外部 Agent 的行号/文本定位。
   - CodeMirror 6 以纯文本为唯一状态，Live Preview 完全由 `Decoration` 渲染，未改动行 **0 Diff**。
2. **`.md` 与 `.tex` 真正一套引擎（维护成本从 ~2x 降至 ~1.1x）**：
   - Overleaf 已全面迁移至 CodeMirror 6 + Lezer 增量语法树。
   - `.md`（`@codemirror/lang-markdown`）与 `.tex`（`codemirror-lang-latex`）共用同一套选区坐标、批注高亮、KaTeX 行内公式 Widget、`Cmd+K` 浮层与红绿 Diff。
3. **彻底绕开 ProseMirror 树级 Diff 黑洞**：
   - Tiptap 官方 Comments 与 Tracked Changes 均为**闭源付费 Pro**；开源 `prosemirror-changeset` 无法直接对比静态文本快照，在表格、嵌套列表和数学公式块上极易崩溃。
   - CodeMirror 6 官方维护的 **`@codemirror/merge` (`unifiedMergeView`)**（MIT）开箱即提供行内红绿 Diff、词级细高亮、每块 Accept/Reject 按钮、hunk 跳转与原生 Undo 栈。
4. **中文 IME 与大文件性能最稳**：
   - CM6 原生把 CJK 输入法组合态作为一等公民处理，规避了 `contenteditable` 富文本编辑器在浏览器升级时频繁出现的吞字、重复上屏与光标错位问题。
5. **唯一权衡的优雅补偿**：
   - 复杂 Markdown 表格在 Live Preview 中聚焦时会展开为源码编辑；通过提供一个一键切换的**只读精排版阅读态（`markdown-it` + `katex`）**即可完美补偿复杂表格与长文通读体验。

### 3.2 成熟开源依赖清单（全量 MIT / Apache-2.0，零闭源 Pro 依赖）

| 模块 | 推荐开源包 | 协议 | 用途说明 |
| :--- | :--- | :--- | :--- |
| **编辑核心** | `@codemirror/state`, `@codemirror/view`, `@codemirror/commands`, `@codemirror/language`, `@codemirror/search` | MIT | 核心文本缓冲区、Decoration、Compartment、Tooltip、Undo 栈 |
| **Markdown** | `@codemirror/lang-markdown`, `@lezer/markdown` | MIT | GFM 增量解析（含表格/任务列表/删除线）+ Live Preview 装饰参考 `codemirror-live-markdown` / `Zettlr 3.x` |
| **LaTeX 源码** | `codemirror-lang-latex` | MIT | `.tex` 语法高亮、`\begin...\end` 闭合、折叠与基础补全 |
| **公式 / 图表 / 阅读态** | `katex`, `mermaid`, `markdown-it` | MIT | `.md` 与 `.tex` 共用 KaTeX 行内公式 Widget；可选只读精排版视图 |
| **红绿 Inline Diff** | `@codemirror/merge` | MIT | `unifiedMergeView` 行内红绿 Diff + 逐块 Accept/Reject + 折叠未改动区 |
| **模糊文本锚定** | `approx-string-match` | MIT | Hypothesis Myers 位并行模糊匹配，纯 TS，前端与 Node MCP 共享 |
| **文件监听与三方合并** | `chokidar`, `node-diff3`, `zod` | MIT | 目录级防原子重命名监听、人类未保存冲突合并、Schema 校验 |
| **MCP 与流式解析** | `@modelcontextprotocol/sdk`, `eventsource-parser` | MIT | 外部 Codex/CC MCP 服务；轻量 BYOK SSE 解析（~2KB） |
| **二期 `.tex` PDF 预览（可选）** | `pdfjs-dist`, `synctex-js`（+ 本地 `tectonic` / `latexmk`） | Apache-2.0 / MIT | 编译与双向 SyncTeX 定位 |

---

## 4. 详细模块设计

### 4.1 DS Harness 宿主集成与桌面端兼容性

#### 4.1.1 桌面端兼容性说明
- **官方 DSH Desktop（`DeepSeek Harness.app`）**：底层为 Electron 壳 + `RunAsNode` 托管 DSH Host，窗口加载同一套 `@deepseek-ai/dsh-web-app` 前端（支持 `window.dshDesktop` 桥接）。**标准 DSH Host + Web Client 插件可直接原生运行于 DSH Desktop 与 DSH Web。**
- **安装方式**：通过 DSH Desktop 的 `Plugins → Add plugin` 或 CLI `dsh plugin --profile <profile> add <path-or-pkg>` 安装到用户 `~/.dsh/profiles/<profile>/node_modules/`（位于普通磁盘目录，无 `app.asar` 限制）。

#### 4.1.2 打包与 Cordis 规范（硬性红线）
参考本地仓库 `/Users/xuhaoran/.dsh/bot/workspace/ds-bot-upstream/ds-bot/package.json`、`scripts/build-client.mjs` 及 `src/host/skills/ds-bot-plugin-dev/references/dsh-plugins-and-connectors.md`：
- `package.json` 必须满足：
  - 所有 `@deepseek-ai/*` 必须放在 `"peerDependencies"` 且版本统一为 `"*"`（**严禁**写入 `dependencies` / `bundledDependencies`，否则破坏 Cordis 单例）。
  - `"type": "module"`, `"main": "plugin.js"`, `"exports": { ".": "./plugin.js", "./client": "./client.js" }`。
  - `"dsh": { "client": { "platform": "web" }, "bundle": { "patch": "./cordis.patch.yml" } }`（按 Step 0 核验微调）。
- **Host 懒加载入口（`plugin.js`）**：顶层仅导出 `name`（例如 `'dsh-doc-studio'`，严禁使用保留名 `'bot'`、`local-*`、`local-acp-*`）和 `inject`，在 `async apply(ctx, config)` 内 `await import('./src/host/index.js')`。
- **Client 打包格式（`client.js`）**：打包为 CJS 并外包 `window.__ModuleLoader__.load({ id, factory: (require) => ... })`，返回含 `Symbol.toStringTag: 'Module'` 的导出对象；将 `react`、`react-dom`、`@deepseek-ai/dsh-client-ui-primitives` 设为 `external`。
- **与 `ds-bot` 共存安全**：
  - 绝不假设 `sessionId === botId`（DS Bot 存在换段 part session、群聊 session 与后台任务 session）。
  - 绝不直接修改活 `<DSH_HOME>/profiles/<profile>/cordis.patch.yml`、`package.json` 或 `bot/state.json`。

#### 4.1.3 原生右侧分栏与左侧对话联动
1. **注册原生右侧栏 Tab（「左对话、右文档」）**：
   - 使用 DSH 原生 `@deepseek-ai/dsh-client-ui-sidebar-right`：
     - `ctx.sidebarRightTabs.register({ id: 'doc-studio', ... })`
     - `ctx.slots.register({ name: 'sidebar.right.pane.tab', key: 'doc-studio' }, DocStudioTab)`
   - 打开方式：`ctx.sidebarRight.openTab('doc-studio')` 或自定义资源协议 `ctx.sidebarRight.openResource('dsh-resource://doc-studio/...')`（避免粗暴抢占内置只读 `documentpreview`，可由按钮/右键/工具触发打开）。
   - 当前活跃 Session 感知：通过 `ctx.sessions.list` 定位 `(s.retainedBy?.mainView ?? 0) > 0` 的活跃会话，右侧工作区默认跟随该会话的工作目录。
2. **右侧选批注 → 左侧对话交接（双通道）**：
   - **默认通道（注入输入框，人工确认再发）**：调用 Composer 的 `inputActions.insertQuote(fullPrompt, compactSummary)` 或 `inputActions.insertText(...)`，写入精简指针指令（文件路径 + 待处理批注 ID 列表 + 简短摘要），避免大段原文塞爆聊天气泡。
     - *兜底桥接范式*（若 `sidebar.right.pane.tab` 无法直接读取 `inputActions`）：同步注册一个零占位的轻量桥接组件到 `conversation.input.left`（已于 `ds-bot/src/client/composer.js` L229-243 生产验证），监听插件内共享响应式信号触发 `inputActions.insertQuote/insertText` 并聚焦输入框。
   - **快捷通道（一键直接发送）**：通过 Host 端 `ctx.sessionController.prompt({ requestId, sessionId, mode: 'queue', content }, signal)` 投递（注：在 DS Bot 群聊场景下需先在 Step 0 实测路由一致性，一期默认推荐 Composer 注入）。

#### 4.1.4 同源 HTTP + 短轮转 SSE 通信
- Host 端注入 `connection`，通过 `ctx.connection.fetch.register({ path: '/api/doc-studio', methods: ['GET', 'POST'], requestBody: 'buffered', fetch })` 暴露接口。
- 前端使用相对路径 `fetch('api/doc-studio/...', { credentials: 'same-origin' })`，天然继承 DSH 同源 Cookie 鉴权，无需另起端口或配置 CORS。
- **SSE 轮转要求**（借鉴 `ds-bot/src/host/feed.js`）：SSE 事件流（用于推送磁盘变更、批注更新与 `Cmd+K` 流式输出）对长连接设置 **6 秒优雅断开并由前端带 `lastEventId` 自动重连**，避免阻塞 DSH Desktop 升级/重启时的 10 秒排空锁。

---

### 4.2 编辑器视图与 `.md` / `.tex` 双格式策略

1. **三态无闪烁切换（基于 CM6 `Compartment`）**：
   - **Live Preview 态（`.md` 默认）**：非光标所在行隐藏 `#`、`**`、`*`、链接 URL 等语法标记；KaTeX 数学公式、Mermaid 图表、行内图片通过 `WidgetType` 原地渲染；光标进入对应范围即时展开源码编辑。
   - **增强源码态（`.tex` 默认，`.md` 可一键切换）**：
     - `.tex` 加载 `codemirror-lang-latex` + **100% 复用** KaTeX 行内公式预览 Widget（识别 `$...$`、`$$...$$`、`\(...\)`、`\[...\]` 及常见 `equation`/`align` 环境）。
     - **公式防吞文保护**（借鉴 `xiaolai/vmark`）：行内公式遇到空行或文档结尾强制中止解析，防止用户输入半个 `$` 时导致下半篇论文公式全部错乱。
   - **只读精排版态（`.md` 可选切换）**：`markdown-it` + `katex` + `mermaid` 渲染，用于长文通读与复杂多列表格阅览。
2. **CJK 排版细节**：
   - CSS 统一配置舒适行高（`1.75–1.85`）、中英文混排字体栈、适当段落留白与 `text-autospace`（Chromium 支持）；代码与 `.tex` 命令保持等宽字体可读性。
3. **`.tex` 二期扩展预留（一期不阻塞）**：
   - 若用户本机安装 `tectonic`（推荐，单二进制自动拉宏包）或 `latexmk`，可在右侧增加可折叠 PDF 预览分栏（`pdfjs-dist` + `synctex-js` 双向定位）；若有 `texlab` 可经标准 LSP 桥接入 CM6 补全 `\cite{}`/`\ref{}`。

---

### 4.3 划词批注系统与双存储适配器（Sidecar + Inline 可切换对比）

#### 4.3.1 统一数据模型
```ts
export interface TextQuoteAnchor {
  exact: string;            // W3C TextQuoteSelector: 选中的原始文本
  prefix: string;           // 前 32~64 字符上下文
  suffix: string;           // 后 32~64 字符上下文
  hintStartOffset?: number; // 字符偏移提示（用于重复片段消歧）
  hintStartLine?: number;   // 1-based 行号提示
  hintEndLine?: number;
}

export interface CommentMessage {
  id: string;               // e.g. "m_01"
  author: string;           // "user" | "codex" | "claude-code" | "bot:<name>"
  role: "human" | "agent";
  body: string;
  createdAt: string;        // ISO-8601
}

export interface CommentThread {
  id: string;               // 短 ID，如 "c_1a2b"
  file: string;             // 相对工作区路径
  scope: "selection" | "file";
  anchor?: TextQuoteAnchor; // scope === "selection" 时必填
  status: "open" | "resolved";
  orphaned?: boolean;       // 运行时计算：模糊锚定失败时标为 true
  messages: CommentMessage[];
  updatedAt: string;
}

export interface CommentStorageAdapter {
  readonly mode: "sidecar" | "inline";
  load(filePath: string, docText: string): Promise<CommentThread[]>;
  save(filePath: string, docText: string, threads: CommentThread[]): Promise<{
    updatedDocText?: string; // 仅 inline 模式返回更新后正文；sidecar 模式为 undefined
  }>;
}
```

#### 4.3.2 抗 AI 改写的模糊锚定引擎（`FuzzyAnchorEngine`）
所有锚定计算均在**原始纯文本层**完成（浏览器端与 Node MCP 端共享同一代码），基于 **`approx-string-match`** 实现三层回退：
1. **L1 精确命中**：按 `prefix + exact + suffix` 精确检索；多处命中时取最接近 `hintStartOffset` / `hintStartLine` 的位置。
2. **L2 模糊匹配**：用 `approx-string-match` 对 `exact` 做容错率 15%–20% 的 Myers 位并行近似匹配，并结合 `prefix`/`suffix` 局部窗口相似度打分重锚。
3. **L3 孤儿降级**：整段被 AI 彻底改写导致匹配失败时，标记 `orphaned: true`，挂在原 `hintStartLine` 附近或侧栏顶部提示人工处理，**绝不静默删除批注**。

#### 4.3.3 双存储驱动设计（均实现，支持按文件/全局切换实测对比）
- **驱动 1：Sidecar 模式（默认开启）**
  - 存储位置：工作区根目录 `.ds-comments/<relative-path>.json`（保持文档目录洁净，用户可按需纳入 Git 或写入 `.gitignore`）。
  - 优点：`.md` 与 `.tex` 正文 100% 纯净，零语法破坏风险，外部 Agent 编辑正文不会误删评论，跨格式一套逻辑通吃。
- **驱动 2：Inline 块注释模式（可选切换，用于与 Sidecar 对比体验）**
  - **明确避坑规则**：
    - 严禁使用 CriticMarkup（GitHub 裸露显示且与 LaTeX `{}` 冲突）。
    - `.tex` **严禁在句中插入 `%`**（会注释掉同行后续 LaTeX 代码及闭合括号导致编译失败），且严禁插入 `verbatim`/`lstlisting`/`minted` 环境内。
  - **统一安全格式（仅允许置于目标段落正上方的独立整行块注释）**：
    - `.md` 文件：
      ```markdown
      <!-- @ds-comment:start id="c_01" status="open" quote="原句摘录" -->
      <!-- [human @ 2026-11-30] 这里补充实验对比基线 -->
      <!-- [agent @ 2026-11-30] 已补充 Table 2 对比数据，请复核 -->
      <!-- @ds-comment:end id="c_01" -->
      ```
    - `.tex` 文件：
      ```latex
      % @ds-comment:start id="c_01" status="open" quote="exact snippet"
      % [human @ 2026-11-30] 这里符号 \theta_i 与前文定义不一致
      % [agent @ 2026-11-30] 已统一为 \theta_i，请复核
      % @ds-comment:end id="c_01"
      ```
  - 提供一键「清理已解决（resolved）批注」与「Sidecar ↔ Inline 双向迁移」能力，方便实测后平滑切到最终方案。

#### 4.3.4 右侧浮动卡片与防重叠布局
- CM6 侧用 `StateField<DecorationSet>` + `Decoration.mark({ class, attributes: { 'data-comment-id': id } })` 渲染高亮，在 `update()` 中通过 `decorations.map(tr.changes)` 自动跟随输入偏移。
- 通过 `view.requestMeasure` + `view.coordsAtPos(from).top` 收集各批注的 `anchorY`，由右侧 `CommentRail` 用约 30 行贪心防重叠函数计算卡片纵坐标（`cardTop[i] = Math.max(anchorY[i], cardTop[i-1] + cardHeight[i-1] + gap)`）；选中某卡片时以该卡片对齐划词行并向两侧推开。

#### 4.3.5 Agent 工具契约与外部 CLI（Codex / Claude Code）兼容
> **关键边界（已核实）**：DS Bot 运行本地 CLI（Codex / Claude Code）时，其 `LoopbackMcp` 仅暴露团队工具，不会自动桥接 DSH 全局 `ctx.tools`。因此必须将 `CommentService` 抽为无宿主核心，**同时提供两套薄壳**：
> 1. 面向 DSH / DS Bot 模型会话：通过 `ctx.tools` 注册 4 个原生工具 + `ctx.skills.registerProvider` 注册 bundled `SKILL.md`（`source: 'bundled'`, `rank: 550`）。
> 2. 面向外部 Codex / Claude Code：同包提供零 stdout 噪音的 stdio MCP 入口 `bin/dsh-doc-studio-mcp.mjs`（以及可选 loopback Streamable HTTP MCP）+ 同一份 `SKILL.md`。

**4 个原子工具（严格扁平 JSON Schema，禁用 `$ref`/`anyOf`/`oneOf`）**：
1. `comments_list({ file?, status?: "open" | "resolved" | "all", includeContext?: boolean })`  
   返回按文件分组的批注线程，**服务端实时重锚并附带最新 `currentStartLine` / `currentEndLine`、`orphaned` 标志及可选 ±2 行上下文**。
2. `comments_reply({ file, threadId, body, author? })`  
   向线程追加一条 `role: "agent"` 回复，**保持 `status: "open"` 等待人类复核**。
3. `comments_resolve({ file, threadId, resolutionNote?, status?: "resolved" | "open" })`  
   修改线程关闭/重开状态（仅在用户明确授权或人类操作时关闭）。
4. `comments_add({ file, quote?, hintLine?, body, author? })`  
   支持 Agent 主动审稿留评，服务端自动提取 `prefix`/`suffix` 生成标准 `TextQuoteAnchor`。

**配套 `SKILL.md` 核心指令**：
- 接到文档批注修改任务时，先调用 `comments_list(file, status="open")`；
- 按最新行号与 `anchor.exact` 修改正文后，逐条调用 `comments_reply` 简述修改点；
- **默认禁止擅自 `comments_resolve`**，由人类在右侧批注栏核对 Diff 后自行点 Resolve；
- 遇到 `orphaned: true` 或需求歧义时，直接 `comments_reply` 向人类追问。

---

### 4.4 外部变更红绿 Inline Diff 与文件同步状态机

#### 4.4.1 每文件同步状态模型（`DocumentSyncState`）
```ts
interface DocumentSyncState {
  filePath: string;
  approvedBaselineText: string;            // 人类上次确认基线（打开 / 保存 / Accept All 后更新）
  approvedBaselineHash: string;            // SHA-256
  diskShadowText: string;                  // 磁盘最新已读内容
  editorDirty: boolean;                    // 人类是否有未保存的手打修改
  recentSelfWriteHashes: Map<string, number>; // hash -> 过期时间戳（TTL 1500ms）
}
```

#### 4.4.2 6 步生产级 File Watcher 管道（防坑铁律）
1. **目录级监听 + 原子重命名兼容**：使用 `chokidar`（监听父目录或 `atomic: true`），绝不用裸 `fs.watch(filePath)`（防 Agent 写 `.tmp` 后 `rename` 销毁 inode 导致监听静默失效）；同时做 `realpath` 校验防工作区路径穿越。
2. **防抖合并**：`180ms` 防抖（最大等待 `900ms`），合并 Agent 连续写入。
3. **退避重试读取**：应对 rename 瞬间的 `ENOENT` / `EBUSY`（最多重试 3 次 × 50ms）。
4. **内容哈希比对**：计算 SHA-256，绝不依赖 `mtime + size`（规避秒级时间戳精度导致的 racy clean）。
5. **自保存回声过滤**：写入磁盘前先把目标文本 hash 写入 `recentSelfWriteHashes`（TTL 1500ms）；事件到达时若命中该表或等于 `approvedBaselineHash` 则直接忽略（彻底替代脆弱的 `isSaving` 布尔锁）。
6. **按文件串行队列分流**：
   - 若 `editorDirty === false`：推送 SSE 变更事件，前端激活 `unifiedMergeView({ original: approvedBaselineText })`，`doc` 更新为 `diskText`。
   - 若 `editorDirty === true`：**严禁静默覆盖人类输入！** 使用 `node-diff3` 以 `approvedBaselineText` 为共同祖先做三方合并；无冲突块自动合入并高亮审阅，有冲突则明示顶部弹窗由用户选择「审阅磁盘变更」或「保留本地覆盖磁盘」。

#### 4.4.3 红绿 Diff 交互与磁盘一致性闭环
- 使用 `@codemirror/merge` 的 `unifiedMergeView` 挂载在独立 `Compartment` 中，支持：
  - `allowInlineDiffs: true`（行内词/字符级高亮）；
  - `mergeControls: true`（逐 hunk Accept / Reject 控件）；
  - `collapseUnchanged: { margin: 3, minSize: 4 }`（长论文按需折叠未改动段落）；
  - 顶部审阅条展示剩余 hunk 数（`getChunks(state).length`）、上/下一处跳转（`goToPreviousChunk` / `goToNextChunk`）及 `Accept All` / `Reject All`。
- **关键闭环（Reject 写回磁盘）**：
  - 外部 Agent 的改动早已写入磁盘；每当用户点击某 hunk 的 **Reject**（或 **Reject All**），必须将**人类决断后的最新全文回写磁盘**（同时记入 `recentSelfWriteHashes`），当剩余 hunk 归零时自动退出 Diff 态并刷新 `approvedBaselineText`，确保外部 Agent 下一轮读取到的永远是人类认可的版本。
  - 若用户在审阅态对某处绿色新增不满意，也可直接选中它挂一条新 Comment 再次交回 Agent 迭代。

---

### 4.5 轻量 Cursor 风格 `Cmd+K` 内联改写与提问

#### 4.5.1 交互与严格局部作用域
- 在 `.md` 或 `.tex` 中选中文本按 `Cmd+K`，通过 CM6 `showTooltip` 在选区正上方弹出极简悬浮条，提供两个 Tab：
  - **`Edit`（默认）**：输入一句话指令（如“改得更学术凝练”、“降重”、“检查公式推导”）。
  - **`Ask`**：针对选中片段提问，答案在气泡内流式渲染（支持 Markdown/KaTeX），提供 `[复制]` / `[插入下方]` / `[关闭]`，零文档污染。
- **选区整段替换策略**（而非 Search/Replace 锚点）：
  - 发送给模型的上下文严格限定为：`prefix`（前 20–40 行只读上下文）+ `<selection>...</selection>` + `suffix`（后 20–40 行只读上下文）+ 用户指令。
  - 要求模型仅输出 `<replacement>...</replacement>` 内的替换文本，前端流式剥离标签，**0 锚点匹配失败率**。
  - **格式保护 Prompt**：
    - `.tex` 模式显式约束：“严禁改动未提及的 `\label{}`、`\cite{}`、`\ref{}` 及自定义宏，不引入新宏包，保持原缩进”。
    - `.md` 模式约束：“保持原有标题层级、列表风格及数学公式定界符（`$` / `$$`）”。

#### 4.5.2 流式输出复用同一套红绿 Diff
- 提交 `Edit` 后锁定选区，记录 `original = 当前全文`。
- 收到流式 token 时累积到 `streamBuffer`，按 **50–80ms 节流** 更新 `doc = prefixDoc + streamBuffer + suffixDoc` 并挂载 `unifiedMergeView({ original })`。
- 用户可随时按 **`Cmd+Enter` 接受**（提交并刷基线）或 **`Esc` 中止**（触发 `AbortController.abort()` 并一键回滚至 `original`）。

#### 4.5.3 极简双模型后端（宿主复用优先 + BYOK 兜底）
统一抽象：
```ts
export type InlineLLMClient = (req: {
  messages: { role: 'system' | 'user'; content: string }[];
  signal: AbortSignal;
}) => AsyncIterable<string>;
```
1. **默认后端（直接复用 DSH 已配置模型）**：
   - Host 端注入 `llm`，通过 `ctx.llm.stream({ provider, model, messages, signal, purpose: 'inline-edit' })` 发起单轮直连流式请求，**绕过 Agent Loop，不污染任何 Session 对话日志**。
   - 路由规则：自动过滤 `local-*` / `local-acp-*`（本地 CLI 启动慢且不适合秒级内联补全）与无凭证 provider；允许用户在插件设置中指定一个低延迟模型（如 Flash / Chat），默认回落到 `agentDefaultModel.currentSelection()` 的可用 API 模型。
   - 因绕过 Agent Loop 不经过 `dsh-llm-retry`，需在 `llm-bridge.ts` 内包一层轻量重试（参考 `ds-bot/src/host/models.js` 的 `assembleLlmStream`）。
2. **可选 BYOK 兜底**：
   - 在 Host 端（Node 侧，规避浏览器 CORS 且不向前端暴露明文 Key，凭据走 DSH Secret 体系）使用原生 **`fetch` + `eventsource-parser`**（~2KB），仅配置 `baseURL / apiKey / model` 即可通吃 OpenAI、DeepSeek、OpenRouter、Ollama、vLLM 等任意兼容端点。

---

## 5. 开工前必做：Step 0 实机契约核验清单

> **给执行 Agent 的硬性门禁**：以下 4 项涉及当前本机 `DeepSeek Harness.app` 运行时 `.d.ts` 与 profile 环境，调研阶段尚未读取本机应用包内部文件。**编写任何插件挂载代码前，必须先执行实机核验，严禁盲猜未验证的 DSH API 签名。**

1. **核实本机运行环境与 Profile**：
   - 确认 `dsh --version` 及 `DeepSeek Harness.app` 实际使用的 profile 名（如 `desktop` / `web`）与 `@deepseek-ai/*` 精确版本。
2. **核实右侧栏精确签名**：
   - 查阅本机 profile `node_modules/@deepseek-ai/dsh-client-ui-sidebar-right/*.d.ts`（或通过 `cordis_inspect_query`）：确认 `ctx.sidebarRightTabs.register(...)` 的完整字段（`id`, `kind`, `patterns`, `priority`, `title`, `icon` 等）以及 `sidebar.right.pane.tab` 组件 props / `useTabInfo()` 签名。
3. **核实左侧 Composer 注入可达性**：
   - 查阅 `node_modules/@deepseek-ai/dsh-client-ui-conversation/*.d.ts`：确认右侧栏 Tab 能否直接取得当前活跃会话的 `inputActions`；若不能，立即采用已验证的 `conversation.input.left` 隐藏桥接组件模式（参考 `/Users/xuhaoran/.dsh/bot/workspace/ds-bot-upstream/ds-bot/src/client/composer.js` L229-243）。
4. **核实 `ctx.sessionController.prompt` 在 DS Bot 会话下的边界**：
   - 若要开启“一键直发”快捷按钮，需实测在普通 Session、DS Bot 私聊与群聊会话下的投递行为；若群聊存在路由差异，一期仅保留最稳妥的「插入到左侧输入框」主路径。

---

## 6. 分阶段实施路线与验收标准（Milestones）

### M1：干净插件骨架 + 单核编辑器 + 双模式批注闭环（核心 MVP）
- **交付内容**：
  - 完成 Step 0 核验并搭建 `dsh-doc-studio` DSH 插件包（Host `/api/doc-studio` + 原生右侧栏 Tab `doc-studio`）。
  - 集成单核 CodeMirror 6：`.md` Live Preview（含 KaTeX / Mermaid / 只读精排版切换）+ `.tex`（`codemirror-lang-latex` + 共用 KaTeX 公式预览）。
  - 实现 `CommentService` + `FuzzyAnchorEngine`（`approx-string-match`）+ `SidecarJsonAdapter`（默认）与 `InlineBlockCommentAdapter`（可切换对比）。
  - 实现右侧防重叠浮动批注卡片 + 一键「插入到左侧对话」。
  - 注册 DSH `ctx.tools`（4 个原子工具）+ Bundled `SKILL.md` + 独立 stdio MCP 入口 `bin/dsh-doc-studio-mcp.mjs`。
- **验收标准（DoD）**：
  - 在 `DeepSeek Harness.app` 中原生打开右侧文档栏，与左侧对话组成「左对话、右文档」分屏，不与 `ds-bot` 抽屉冲突。
  - 在同一篇含公式的 `.md` 和 `.tex` 上分别划词留评，切换 Sidecar / Inline 模式后均不破坏原有排版与 LaTeX 语法。
  - DSH Bot 与外部 Claude Code / Codex 均能调用 `comments_list` 精准定位批注，修改文件后调用 `comments_reply` 回填右侧卡片。

### M2：外部变更红绿 Inline Diff 安全网（Nimbalyst 级体验）
- **交付内容**：
  - 落地 `DocSyncEngine`（`chokidar` 目录监听 + 防抖 + SHA-256 基线 + `recentSelfWriteHashes` 1.5s TTL + `node-diff3` 人类脏编辑保护）及 6s 轮转 SSE 推送。
  - 集成 `@codemirror/merge` `unifiedMergeView`（Compartment 动态挂载、逐 hunk Accept/Reject、全部接受/撤回、Reject 后回写磁盘并更新基线）。
- **验收标准（DoD）**：
  - 外部 Codex / Claude Code 或 DSH Bot 修改当前打开的 `.md`/`.tex` 后，1 秒内右侧自动亮出红绿 Diff，不静默覆写。
  - 手动保存不触发自循环假 Diff；逐块 Accept/Reject 正常工作，点 Reject 后磁盘内容与编辑器内容完全一致；全部解决后自动退出 Diff 态。
  - 人类有未保存手打内容时，外部修改不会覆盖人类输入，而是触发三方合并或显式冲突提示。

### M3：轻量 `Cmd+K` 论文精修闭环
- **交付内容**：
  - 实现 `Cmd+K` 悬浮条（`Edit` / `Ask` 双模式）+ `.md`/`.tex` 格式保护 Prompt。
  - 接入 `ctx.llm.stream()`（默认复用 DSH 模型，过滤 `local-*` 路由）+ 可选 Host 侧 BYOK（`fetch` + `eventsource-parser`）。
  - `Edit` 流式输出按 50–80ms 节流实时喂入 `unifiedMergeView`，支持 `Cmd+Enter` 接受与 `Esc` 中止回滚。
- **验收标准（DoD）**：
  - 在 `.md` 和 `.tex` 中选中一句话按 `Cmd+K` 润色，2 秒内看到流式红绿 Diff，按 `Esc` 零残留回滚，按 `Cmd+Enter` 落盘且全文其他行 0 Diff。
  - `Ask` 模式气泡内正常渲染公式回答，不写入任何内容到文件或 DSH 对话历史。

### M4（按需迭代）：双模式实测收口与学术增强
- 用 2–3 篇真实论文与技术文档对比 **Sidecar vs Inline** 批注模式（记录锚定稳定性、裸 Agent 准确率、Git 洁净度、`.tex` 编译零故障率），收敛最终默认策略。
- 按需补充 `.tex` 本地 `tectonic`/`latexmk` 编译 + `pdfjs-dist` + `synctex-js` 双向 PDF 预览分栏。
- 按需将 `packages/core` + `packages/editor` 封装为独立 `npx dsh-doc-studio` 本地 CLI 浏览器工作台或 Tauri 桌面端。

---

## 7. 关键参考实现索引（供执行 Agent 查阅）

- **DSH 插件与客户端桥接本地参考（工作区内已验证）**：
  - 插件打包与清单：`ds-bot-upstream/ds-bot/package.json`、`ds-bot-upstream/ds-bot/scripts/build-client.mjs`
  - 右侧栏与 Composer 注入桥接：`ds-bot-upstream/ds-bot/src/client/index.js`、`ds-bot-upstream/ds-bot/src/client/composer.js`、`ds-bot-upstream/ds-bot/src/client/right-panel.js`
  - 同源 `/api` 与 6s 轮转 SSE：`ds-bot-upstream/ds-bot/src/host/channel.js`、`ds-bot-upstream/ds-bot/src/host/feed.js`
  - `ctx.llm.stream` 单轮调用与重试：`ds-bot-upstream/ds-bot/src/host/models.js`、`ds-bot-upstream/ds-bot/src/host/btw.js`
  - Bundled Skill 与 MCP Schema 规范：`ds-bot-upstream/ds-bot/src/host/maintenance-skills.js`、`ds-bot-upstream/ds-bot/src/host/tool-schema.js`
  - 插件开发文档：`ds-bot-upstream/ds-bot/src/host/skills/ds-bot-plugin-dev/SKILL.md` 及 `references/dsh-plugins-and-connectors.md`
- **外部开源架构借鉴**：
  - `codemirror-live-markdown` / `Zettlr 3.x` / `SilverBullet`（CM6 Live Preview 装饰器样板）
  - `Plannotator` / `crit.md` / `Commentary`（Sidecar 批注与 Agent 审阅流）
  - `Nimbalyst` / `xiaolai/vmark`（外部变更红绿 Diff 交互、CJK 排版与公式防吞文规则）
