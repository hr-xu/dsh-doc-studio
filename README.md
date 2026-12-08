# dsh-doc-studio

**给 AI 时代的本地长文与论文写作补上「审阅层」。**

`dsh-doc-studio` 是面向 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai) 的原生「左对话、右文档」本地 Markdown（`.md`）与 LaTeX（`.tex`）审阅精修插件，同时提供独立 stdio MCP Server，可无缝接入 **Claude Code / Codex** 等本地 Agent。

它坚持以**纯本地纯文本文件为唯一真相源**（100% 字节无损、零额外 Git Diff 噪音），把 **Google Docs / 飞书式的侧边划词批注**、**Cursor 式的红绿 Inline Diff 安全网与轻量 `Cmd+K`**，以及**面向 AI 的结构化荧光笔偏好信号**，整合进同一套轻量的本地工作台。

<!-- 预览截图：亮色审阅与暗色红绿 Diff -->
<p align="center">
  <img src="./docs/assets/preview-light.png" alt="dsh-doc-studio 亮色模式：Live Preview、KaTeX 公式、三种荧光笔标记与右侧折叠批注栏" width="100%" />
</p>
<p align="center">
  <img src="./docs/assets/preview-dark-diff.png" alt="dsh-doc-studio 暗色模式：外部 Agent 改稿红绿 Inline Diff、Mermaid 图表与批注回评" width="100%" />
</p>

---

## 为什么做它？

高频用 AI Agent 写论文、技术方案和深度长文时，真正卡住人的往往不是“写不出初稿”，而是进入反复打磨后的三件事：**改不动**（来回复制粘贴上下文）、**不敢让 AI 乱改**（容易动到不该改的段落或破坏 `\cite{}` / 公式）、以及**云文档 + MCP 的格式失真与同步摩擦**。

我们认为：**深度思考、论文写作与 AI 高频迭代应当留在本地纯文本（`.md` / `.tex`），云文档只适合作为终稿的单向发布面。**

| 能力对比 | 传统本地 MD 编辑器<br>（Typora / Obsidian） | 云文档 + MCP<br>（飞书 / Notion） | 代码 IDE / CLI<br>（Cursor / CC / Codex） | **dsh-doc-studio** |
| :--- | :---: | :---: | :---: | :---: |
| 本地纯文本无损 / 零 Git Diff 噪音 | ✅ | ❌ | ✅ | ✅ |
| `.md`（公式/图表）与 `.tex` 双格式兼顾 | ❌ | ❌ | ⚠️（偏源码） | ✅ |
| 右侧划词批注线程 → 一键交给 AI 回改 | ❌ | ⚠️ | ❌ | ✅ |
| 外部 Agent 改稿自动亮红绿 Inline Diff | ❌ | ❌ | ⚠️（偏代码 Git Diff） | ✅ |
| 荧光笔正向 / 保护信号（告诉 AI 别动哪、照谁写） | ❌ | ❌ | ❌ | ✅ |
| 选区 `Cmd+K` 局部改写与提问 | ❌ | ⚠️ | ✅ | ✅ |

---

## 核心工作流

### 1. 左对话、右文档：划词批注与顺滑过稿
- **双格式一套内核**：`.md` 支持 **Live Preview / 源码 / 只读精排版** 三态无闪烁切换（内置 KaTeX 公式与 Mermaid 图表，只读精排版态同样支持划词批注与 `⌘K`）；`.tex` 提供 LaTeX 语法高亮与共用 KaTeX 行内公式预览（含未闭合 `$` 防吞文保护）。
- **右侧批注栏与防重叠过稿**：选中任意文本按 `⌘⇧M` 或点悬浮胶囊「批注」留评，也支持「整篇批注」。密集批注自动折叠为紧凑摘要并展示草稿/回复数徽标，可用 `⌥[` / `⌥]` 顺着文档逐条过稿，点「解决」自动收起并跳下一条。
- **一键交由 AI 讨论或改稿**：勾选待处理批注点「与 AI 讨论」，向左侧对话输入框注入精简指针（文件路径 + 批注 ID），不塞爆聊天气泡；Agent 改稿后通过 `comments_reply` 回填修改说明，**默认不擅自关闭批注**，由你核对 Diff 后自行解决。
- **正文零侵入存储 + 抗改写锚定**：默认采用 Sidecar 存储（`<workdir>/.ds-comments/<rel>.json`），正文 0 污染；也提供安全整行块注释的 Inline 模式并支持一键双向无损迁移。底层采用三层模糊锚定引擎，改稿后自动跟随，无法定位的标为「失联」而不静默丢弃。

### 2. 外部改稿安全网：红绿 Inline Diff 逐块审阅
- 无论外部是 **DSH Bot、Claude Code 还是 Codex** 修改了当前打开的 `.md` / `.tex`，编辑器都不会静默覆写，而是在 1 秒内自动亮出 **红删绿增 Inline Diff**。
- 支持逐块或全量 **Accept / Reject**；**点击 Reject 会立即将你裁决后的版本原子回写磁盘**并刷新基线，确保 Agent 下一轮读取到的始终是你认可的版本。
- 当编辑器内有未保存的手打修改、同时磁盘发生外部变动时，自动触发三方合并或弹出冲突裁决横幅，防止人类输入被覆盖。

### 3. 荧光笔标记（Marks）：给 AI 传正向品味与保护信号
批注解决的是“哪里不对”，而荧光笔解决的是“**哪里写得好、哪里一字不能动**”——它是附着在文本上的持久属性，不是待办，不进批注栏：

| 类别 | 快捷键 | 视觉样式 | 给 AI 的语义 |
| :--- | :---: | :--- | :--- |
| **保留** | `⌘⇧1` | 绿色实线下划线 | 原文一字不改，不要顺手改写或精简 |
| **佳作** | `⌘⇧2` | 柠檬黄荧光底色 | 喜欢的表达与节奏，新写或润色内容照此风格 |
| **留意** | `⌘⇧3` | 蓝色虚线下划线 | 在意的细节或口径，保持准确、总结别漏 |

- 每条标记都可附一句简短理由（往往是给 AI 最有效的风格/约束提示）；顶栏图例支持按类别单独隐藏或显示（仅控制视图清爽度，不影响发给 AI）。
- 改稿后唯一匹配的原句自动跟随，近似或重复命中进入「待定位」供你对照候选确认；另存为新版本后，可在「更多」中一键 **「从上一版带入荧光笔标记」**。
- 通过三条通道自动透传给 AI：`Cmd+K` 窗口自动附带、「与 AI 讨论」指针按类列出、外部 Agent 通过 `marks_list` 主动读取。*(注：当前「保留」通过结构化提示词与红绿 Diff 人工复核双重保障，尚非底层写锁。)*

### 4. 轻量 `Cmd+K`：秒级局部改写与提问
- 选中文本按 `⌘K`（或在胶囊点击「改写」「提问」），仅携带选区与前后各最多 30 行只读上下文发起单轮流式请求：
  - **改写（Edit）**：流式直进红绿 Inline Diff，`⌘↵` 落盘确认，`Esc` 立即中断并字节级零残留回滚；自动保护 `.tex` 中的 `\cite{}`、`\label{}`、`\ref{}` 及公式定界符。
  - **提问（Ask）**：浮层气泡内流式渲染 Markdown + KaTeX 回答，支持复制、插入选区下方或转为批注，不污染正文与左侧会话历史。
- 默认直接复用宿主 DSH 已配置的模型（可在面板右上自由切换或选「跟随宿主」），也支持 Host 侧 BYOK OpenAI-Compatible 端点兜底（通过 `DSH_SECRET_DOC_STUDIO_API_KEY` / `DSH_DOC_STUDIO_API_KEY` 配置）。

---

## 快捷键速查

| 快捷键（macOS） | 功能 |
| :--- | :--- |
| `⌘⇧M` | 为当前选区添加批注 |
| `⌘⇧1` / `⌘⇧2` / `⌘⇧3` | 添加荧光笔标记（保留 / 佳作 / 留意） |
| `⌘K` | 打开选区改写 / 提问浮层（`⌘↵` 采纳，`Esc` 中止回滚） |
| `⌥[` / `⌥]` | 跳转到上一条 / 下一条未解决批注 |
| `⌘S` | 保存文档并刷新审阅基线 |

---

## 快速开始

### 方式一：安装到 DeepSeek Harness（推荐，完整「左对话、右文档」体验）

1. **获取插件包**：从 GitHub Releases 下载预构建的 `dsh-doc-studio-<version>.tgz`（或参考下方「本地构建」自行生成 `release/dsh-doc-studio-*.tgz`）。
2. **安装插件**：在 DSH 中打开 **「Plugins → 安装插件」**，选择下载的 `.tgz` 文件（或解包目录 `release/dsh-doc-studio/`）。
3. **开始审阅**：点击普通 Markdown 文件仍沿用宿主默认预览；需要深度审阅精修时，在文件菜单中选择 **「用 Doc Studio 审阅」**，即可在右侧独立标签页打开。

### 方式二：接入外部 Claude Code / Codex（独立 stdio MCP）

即使不在 DSH 界面内对话，外部 CLI Agent 也可以通过标准 stdio MCP 读写同一套批注与荧光笔标记。

先构建一次核心包（如果使用源码仓库）：

```bash
pnpm install --frozen-lockfile
pnpm --filter @dsh-doc-studio/core build
```

然后在 Claude Code / Codex 的 MCP 配置中注册 `bin/dsh-doc-studio-mcp.mjs`：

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

暴露 5 个扁平 JSON Schema 工具：`comments_list`、`comments_reply`、`comments_resolve`、`comments_add`、`marks_list`；配套审阅行为规范见 [`skills/doc-review/SKILL.md`](./skills/doc-review/SKILL.md)。

### 方式三：本地 Playground 零宿主预览 / 源码开发

无需安装 DSH，即可在浏览器里直接体验完整编辑器、批注、荧光笔、红绿 Diff 与 `Cmd+K` 交互（需要 Git、Node.js 24+ 与 pnpm 11+）：

```bash
git clone https://github.com/hr-xu/dsh-doc-studio.git
cd dsh-doc-studio
pnpm install --frozen-lockfile
pnpm playground:dev
```

Playground 内置学术 `.md` 与论文 `.tex` 样稿，顶栏提供「模拟 Agent 改稿 + 回评」「模拟并发冲突」「打开 Cmd+K」以及亮/暗色主题切换。

<details>
<summary>开发者常用命令（类型检查 / 测试 / 打包插件）</summary>

```bash
pnpm typecheck   # 校验 core / editor / playground / host / client 全部 TS 工程
pnpm test        # 运行全部自动化测试
pnpm build       # 构建全部产物并打包 release/dsh-doc-studio-*.tgz
```

</details>

---

## 设计克制与架构原则

- **纯本地纯文本优先**：不引入云账号或私有格式，直接编辑工作区 `.md` / `.tex`，100% 兼容 Git、Pandoc、Zotero 与本地 LaTeX 工具链。
- **不重造 AI 大脑（Harness-First）**：不内置多步 Agent Loop，优先融入 DSH 与 Claude Code / Codex 生态。
- **单核 CodeMirror 6，全量开源依赖**：基于 CM6 Decoration 实现无损 Live Preview 与 `@codemirror/merge` 红绿 Diff，规避富文本 AST 往返序列化污染，全量依赖均为 MIT / Apache-2.0（零闭源 Pro 依赖）。

更深入的系统架构、文件同步状态机、双存储设计与上游契约见 [`docs/architecture.md`](./docs/architecture.md) 及 [`docs/STEP0-CONTRACT.md`](./docs/STEP0-CONTRACT.md)。

---

## Roadmap 与早期试用反馈

目前项目正从个人高频自用走向公开打磨，欢迎所有同样用 AI 写论文或长文的朋友一起试用、提建议：

- **近期规划**：
  - 本地相对路径图片与文档内嵌示意图的审阅渲染支持
  - `.tex` 本地编译（`tectonic` / `latexmk`）与 PDF / SyncTeX 双向跳转预览
  - 将与宿主无关的 `core` + `editor` 封装为独立本地 Web 工作台（`npx dsh-doc-studio`），方便非 DSH 用户配合 Claude Code / Codex 零门槛使用
- **最欢迎的反馈**：真实长稿/论文写作中的卡点、Sidecar vs Inline 模式实测体感、荧光笔类别建议，以及任何 Bug 复现——欢迎直接在 [GitHub Issues](https://github.com/hr-xu/dsh-doc-studio/issues) 提出。

---

## License

[MIT](./LICENSE)
