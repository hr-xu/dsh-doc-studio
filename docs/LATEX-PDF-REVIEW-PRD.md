# LaTeX PDF 审阅与双向联动功能需求文档（PRD & 架构设计）

> 状态：设计定稿（待按步骤推进实现）  
> 目标版本：`v0.4.x`  
> 适用对象：`dsh-doc-studio`（DSH 原生插件 + 独立 MCP Server + Playground）

---

## 1. 背景与核心目标

当前 `dsh-doc-studio` 对 `.tex` 文件仅提供「增强源码 + KaTeX 公式即时渲染」模式。对真实学术论文（尤其是 NeurIPS / ICML / ICLR / ACL / CVPR / IEEE 等多文件顶会项目）而言，仅靠源码视图远远不够：

- 论文通常拆分为 `main.tex` + 多个 `\input{sections/...}` + `macros.tex` + `tables/*.tex` + `refs.bib`；
- 大量自定义 `\newcommand` 宏、跨栏 `booktabs` 表格、`\includegraphics` 插图、`\cite`/`\ref` 编号以及 8/9 页会议篇幅红线，**必须编译出真实 PDF 才能正常通读与审稿**；
- 在 DSH「左 AI 对话、右文档」的工作台布局中，写作者希望**站在审稿人视角直接读 PDF、在 PDF 上划词/框选提批注或 `⌘K`**，而 AI Agent 在后台直接精确修改对应的 `.tex` 分章文件，改完自动重编、同时支持源码 Diff 核对与 PDF 版面验收。

### 1.1 设计原则

1. **本地 `.tex` 纯文本仍是唯一真相源**：批注与荧光笔全部落回对应 `.tex` 文件的既有 Sidecar 存储（`.ds-comments/`），MCP 工具（`comments_list` / `comments_reply` / `marks_list`）零破坏直接可用。
2. **零 Git 仓库污染**：所有 LaTeX 编译中间产物（`.aux` / `.bbl` / `.fls` / `.fdb_latexmk` / `.log` / `.synctex.gz` / `.pdf`）全部隔离输出到独立缓存目录，论文仓库保持 100% 干净。
3. **轻量、现代化、对 Markdown 零开销**：前端使用 `PDF.js` 且仅在打开 `.tex` 时按需懒加载；SyncTeX 解析在 Node 侧用纯 JS 实现（零外部 CLI 强依赖）；编译引擎自动适配本机已有环境（`latexmk` → `tectonic` → 已有 PDF 兜底）。
4. **复用既有协作体验**：批注浮窗、右侧批注栏、轮次归档、三色荧光笔（保留 / 佳作 / 留意）、`⌘K` 改写/提问与源码 Diff 逐块审核全部沿用现有交互与视觉规范，不另造一套心智模型。

### 1.2 明确不做（Non-Goals）

- 不内置数百 MB 的浏览器端 WASM TeX 发行版（速度慢且对会议 `.sty` 生态兼容性差）；
- 不做富文本 WYSIWYG 双向序列化改写 `.tex`（极易破坏宏定义与排版结构）；
- 不做云端编译服务或多人实时协同。

---

## 2. 核心用户场景与交互体验

### 2.1 视图布局（贴合「左对话、右文档」）

延续 Markdown「编辑 / 预览」的清爽切换，避免在笔记本半屏下挤出三根细条：

- **默认单栏切换**：顶栏分段控件为 **`PDF 审阅` | `源码编辑`**；
- **宽屏可选并排**：右侧文档区宽度 ≥ `1080px` 时，顶栏显示轻量 **`分栏`** 开关，可并排查看「源码 + PDF」；
- **多文件项目自动归属**：无论用户点击打开 `main.tex` 还是子文件 `sections/method.tex`，工作台都会识别其所属论文项目（主入口 `main.tex`），并在顶栏显示当前主文件与正在编辑的子文件。

### 2.2 典型审稿与改稿闭环

1. **打开即看成稿**：打开 `.tex` 文件后自动探测主文件与编译引擎，触发后台增量编译；编译完成后直接展示高清可划词 PDF（若缓存中已有最新 PDF 则秒开）。
2. **PDF 原生划词批注 / 标记 / `⌘K`**：
   - 在 PDF 文字层直接拖选任意句子 → 浮出与 Markdown 完全一致的轻量胶囊：`批注 | 标记 | 改写 ⌘K | 提问`；
   - 点击「批注」或「标记」后，底层通过 SyncTeX + 源码模糊匹配自动锁定具体分章 `.tex` 文件和精确字符锚点，写入 Sidecar，并在 PDF 页面上立即绘制黄色批注高亮 / 三色荧光笔。
3. **图表与公式的区域框选批注**：
   - 遇到复杂表格、插图、跨行公式等 PDF 文字层不易划词的区域，可按住修饰键（或点击工具栏「框选批注」按钮）直接在 PDF 页面上拉矩形框；
   - 底层通过 SyncTeX 定位到对应的 `\begin{figure}` / `\begin{table}` / `\begin{equation}` / `\begin{align}` 块（无环境时落到对应源码行），在 PDF 上以柔和虚线框展示，发给 AI 时准确附带对应 `.tex` 源码块。
4. **整篇论文统一批注流**：
   - 在「PDF 审阅」态下，右侧批注栏自动聚合主文件及全部 `\input{}` / `\include{}` 分章的批注，每条批注卡片轻标注所属文件与行号（如 `method.tex · L142`）；
   - 点击批注卡片 → PDF 自动滚到对应页并脉冲高亮；点击「与 AI 讨论」→ 向左侧输入框注入精确的跨分章指针。
5. **双向跳转（SyncTeX）**：
   - **PDF → 源码**：双击 PDF 任意位置（或点批注里的「定位源码」），自动切换到对应子 `.tex` 文件并滚动聚焦到精确行号；
   - **源码 → PDF**：在源码态按快捷键（如 `⌘⇧J`）或点顶栏定位按钮，PDF 自动跳至对应页并短暂高亮定位框。
6. **AI 改稿 → 源码 Diff + 自动重编**：
   - 左侧 AI 修改任意分章 `.tex` 后，触发既有的文件监听与源码 Diff（逐块 `✓ 接受 | ✕ 放弃`），同时后台防抖增量重编 PDF；
   - 审完 Diff 或保存后 PDF 无缝刷新并保持当前阅读页与滚动位置，不跳回第 1 页。
7. **静默容错的编译报错体验**：
   - 编译失败（如漏写 `}`、未定义命令）时，**严格保留上一份可读 PDF 不闪白**；
   - 顶栏出现紧凑的错误提示条（显示错误数与首条错误摘要），展开可逐条点击直接跳到出错 `.tex` 文件的精确行号，或一键「发给左侧 AI 修复」。

---

## 3. 编译引擎与项目探测规范

### 3.1 主文件（Root `.tex`）探测顺序

按以下优先级自动识别，同时支持用户在顶栏手动指定并持久化到项目缓存：

1. 当前打开文件顶部 20 行包含魔法注释 `% !TEX root = <relative-path>`；
2. 当前文件自身包含 `\documentclass`（直接视为主文件）；
3. 向上及同级目录（最多 3 层）扫描包含 `\documentclass` 的 `.tex` 文件，优先匹配常见命名：`main.tex`、`paper.tex`、`ms.tex`、`root.tex`、`thesis.tex`；
4. 若存在多个候选主文件，按最近修改时间默认选第一个，并在顶栏主文件下拉菜单列出全部候选供切换。

### 3.2 多文件依赖树解析

从主文件递归解析 `\input{...}`、`\include{...}`、`\subfile{...}`（忽略 `%` 注释行，自动补齐 `.tex` 后缀，带循环引用保护），产出 `projectFiles: string[]`，用于：

- 汇总整篇论文跨分章批注与荧光笔；
- 监听任意分章 `.tex` / `.bib` 变更以按需触发增量重编；
- 顶栏快速切换查看/编辑任意分章源码。

### 3.3 引擎选择与中英文兼容（英文顶会优先，中文自动识别）

- **默认引擎**：英文顶会论文（NeurIPS / ICML / ICLR / ACL / CVPR / IEEE）默认 **`pdflatex`**（通过 `latexmk -pdf` 驱动，自动完成 `bibtex` / `biber` 多轮交叉引用）；
- **中文自动切换 `xelatex`**：扫描主文件及直接引入的前导文件，命中以下任一信号即自动切到 `xelatex`（`latexmk -xelatex`）：
  - 魔法注释 `% !TEX program = xelatex`（或 `lualatex` 则切 `lualatex`）；
  - `\documentclass{ctexart|ctexrep|ctexbook|ctexbeamer}`；
  - `\usepackage{ctex}` 或 `\usepackage{xeCJK}`；
- **手动覆盖**：顶栏编译器下拉支持 `自动 / pdflatex / xelatex / lualatex / tectonic`，按项目记忆。

### 3.4 工具链降级策略（大项目稳、小机器轻）

后端按顺序探测可用工具链（启动时探测并缓存，允许手动重探）：

1. **`latexmk`（TeX Live / MacTeX / TinyTeX）**：首选，完整兼容所有会议模板与宏包，增量重编通常 1～3 秒；
   ```bash
   latexmk -pdf -synctex=1 -interaction=nonstopmode -file-line-error \
     -outdir=<cacheDir> -auxdir=<cacheDir> <rootRelPath>
   ```
   （`xelatex` / `lualatex` 对应替换 `-pdf` 为 `-xelatex` / `-lualatex`，工作目录 `cwd` 设为项目根以便 `\input`、`\includegraphics`、`\bibliography` 正常解析相对路径）。
2. **`tectonic`（Rust 单二进制，约 20MB）**：当本机未安装 TeX Live 时自动启用，按需下载论文实际用到的宏包；
   ```bash
   tectonic -X compile -Z synctex --keep-logs --outdir <cacheDir> <rootRelPath>
   ```
   （注：Tectonic 基于 XeTeX，同时兼容英文与中文，若极少数老 `pdflatex` 模板不兼容，错误面板中给出清晰提示）。
3. **零编译只读兜底**：当本机既无 `latexmk` 也无 `tectonic`，但项目目录中已存在同名 `<root>.pdf`（及可选 `<root>.synctex.gz`）时，自动进入只读 PDF 审阅态（仍支持阅读、SyncTeX 跳转与批注回写 `.tex`），顶栏轻提示如何安装轻量 `tectonic` 或 `TeX Live`。

### 3.5 产物隔离、并发与安全

- **缓存路径**：`<os.tmpdir() 或 ~/.cache/dsh-doc-studio>/tex/<sha256(absRoot).slice(0, 16)>/`；
- **安全约束**：禁止 `--shell-escape`（默认严格关闭，防恶意 `.tex` 执行任意命令）；禁止路径越界（所有解析文件必须位于 `workdir` 内）；
- **并发与取消**：按项目根路径维护单飞编译队列；新编译请求到来时自动 `SIGTERM` 终止旧进程，防止连续按键或保存堆积子进程；单次编译硬超时（默认 90s，首次 Tectonic 拉包可放宽至 180s）；
- **错误日志解析**：解析 `-file-line-error` 输出与 `! LaTeX Error:` / `! Undefined control sequence.` / `Runaway argument?` 模式，结构化返回 `{ severity: "error" | "warning", file, line, message, raw }[]`。

---

## 4. SyncTeX 双向桥接与 PDF 锚定设计

### 4.1 纯 JS `.synctex.gz` 解析器（`packages/core/src/tex/synctex.ts`）

不强依赖外部 `synctex` 二进制，直接用 Node 内置 `zlib.gunzipSync` 解析 `.synctex.gz`（v1 格式）：

- 解析头部元数据：`Input:<tag>:<path>`（建立 `tag ↔ 规范化相对路径` 映射）、`Magnification`、`Unit`、`X Offset`、`Y Offset`；
- 解析页面块 `{<page> ... }<page>` 内的盒模型记录：
  - `h<tag>,<line>:<h>,<v>:<W>,<H>,<D>`（水平箱 / 文本行节点）
  - `v<tag>,<line>:<h>,<v>:<W>,<H>,<D>`（垂直箱 / 图表块节点）
  - `x` / `k` / `g` 节点作为补充命中点；
- 将 TeX `sp` 坐标统一换算为 PDF 点坐标（`1 pt = 65536 sp`，按 `unit` / `magnification` 换算，Y 轴从页面左上角或左下角统一规范为 PDF.js viewport 坐标系）；
- 内存缓存按 `.synctex.gz` 的 `mtimeMs + size` 键控，重编后自动刷新。

### 4.2 正向查询（`.tex` → PDF）

- 输入：`Array<{ file: string; startLine: number; endLine: number }>`；
- 输出：每个条目对应的 `{ page: number; rects: PdfRect[] }[]`（自动合并同行相邻小框为干净的整行高亮条）；
- 用途：
  1. 将整篇论文所有分章的批注与三色荧光笔批量渲染到 PDF 叠加层；
  2. 源码态触发「跳到 PDF 对应位置」；
  3. AI 改完某段后，PDF 自动高亮并滚到新变动所在页。

### 4.3 反向查询（PDF → `.tex`）与精确锚定

分两种交互路径，全部复用现有 `TextQuoteAnchor`：

#### A. PDF 文字划词（正文、标题、列表、表内文字）
1. 前端从 PDF.js `TextLayer` 拿到选区 `{ page, rects, selectedText }`；
2. 后端用选区首框中心点做 SyncTeX 反向查询，命中 `(file, line)`；
3. 读取 `file` 中 `[line - 4, line + 6]` 范围的源码，使用 **LaTeX 源码↔可见文本映射**（剥离 `\textbf{}`、`\emph{}`、`\textit{}`、`\underline{}`、`\texttt{}` 等行内壳命令，展开简单连字符与空白归一化），将 `selectedText` 精确对齐到源码 `[from, to]`；
4. 用现有 `buildAnchor(sourceText, from, to)` 生成标准 `TextQuoteAnchor`（含 `exact` / `prefix` / `suffix` / `hintStartLine` / `hintEndLine`），同时可选附带 `pdfQuote?: { page: number; rects: PdfRect[] }` 用于 PDF 端精准贴合词级高亮；
5. 若遇到高度自定义宏展开导致文本对齐失败，优雅降级为该源码行的整句/整行锚点，绝不报错丢失用户批注。

#### B. PDF 区域框选（插图、复杂表格、多行公式）
1. 用户在 PDF 上拖出矩形框 `{ page, rect }`；
2. SyncTeX 找出与该矩形框交集最大的 `(file, line)` 集合；
3. 扫描 `file` 源码，若命中行处于 `\begin{figure*}` / `\begin{table*}` / `\begin{equation}` / `\begin{align}` / `\begin{algorithm}` 等环境内，自动将锚点扩展为该环境的开头声明行（或完整环境块，含 `\caption{...}` 与 `\label{...}`）；
4. 在 `anchor` 中附带 `pdfRegion: { page: number; rect: PdfRect }`，PDF 叠加层据此精准渲染区域框选高亮，且 AI 通过 MCP 读到该批注时能直接看到对应的完整图表/公式源码位置。

### 4.4 Schema 兼容性扩展

在 `packages/editor/src/types.ts` 与 `packages/core/src/comments/schema.ts` 的 `TextQuoteAnchor` 上仅增加**可选字段**，对已有 Markdown / LaTeX Sidecar 100% 向后兼容：

```ts
export interface PdfRect {
  /** Normalized 0..1 coordinates relative to PDF page width/height (scale-independent). */
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PdfAnchorHint {
  /** 1-based page number at creation time (re-synced via SyncTeX after recompile). */
  page: number;
  /** Word-level selection rects or a single region box rect. */
  rects: PdfRect[];
  kind: "text" | "region";
}
```

- 坐标全部以页面宽高归一化到 `0..1`，任何缩放倍率下零漂移；
- 论文增删段落导致页码变化后，优先使用 SyncTeX 根据 `.tex` 源码最新行号动态重算页码与位置（`pdfHint` 仅在同页精修词级贴合或无 SyncTeX 时兜底）。

---

## 5. 前端 PDF.js 审阅器与打包架构

### 5.1 轻量化与懒加载策略（遵守 `client.js` 契约）

- 依赖：`pdfjs-dist`（Apache-2.0，纯浏览器端）；
- **绝不把 `pdf.worker.mjs` 内联进 `client.js`**：
  - 构建时将 `pdf.worker.min.mjs` 复制到 `dist/tex/pdf.worker.min.mjs`（仅增加 1 个运行时文件，远低于 DSH 2000 文件上限）；
  - 宿主通过 `GET /api/doc-studio/tex/pdf-worker.mjs` 同源下发（`content-type: text/javascript; charset=utf-8`）；
  - 客户端 `PdfReviewView` 在首次打开 `.tex` 并进入 PDF 审阅态时才初始化 Worker 与渲染实例，打开 `.md` 时零额外内存和初始化耗时。

### 5.2 PDF 审阅组件（`packages/editor/src/components/PdfReviewView.tsx`）

1. **虚拟化按需渲染**：
   - 使用 `IntersectionObserver` 仅渲染可视区及上下各 1 页缓冲页的 Canvas + TextLayer，远离视口页保留等比占位骨架并释放 Canvas 显存（40+ 页长论文流畅滚动不卡顿）。
2. **四层页面叠构**（每页一个 `.ds-pdf-page` 容器）：
   - `CanvasLayer`：按 `window.devicePixelRatio` 渲染高清页面；
   - `TextLayer`：PDF.js 官方透明文字层，支持原生鼠标拖选与复制；
   - `AnnotationLayer`：PDF 内部超链接（点击 `\ref` / `\cite` / 目录自动平滑滚到目标页）；
   - `OverlayLayer`：承载黄色批注高亮、三色荧光笔（保留实线下划线 / 佳作淡紫底色 / 留意蓝色虚线）、区域框选矩形、双击 SyncTeX 脉冲定位框。
3. **顶部精简工具条（复用现有工具栏美学）**：
   - 左侧：`PDF 审阅 | 源码编辑`（宽屏增 `分栏`）、主文件/子文件指示器；
   - 中间：页码指示与跳转（`3 / 9`）、缩放控制（`-` / `100%` / `+` / `适应宽度`）、框选批注模式按钮；
   - 右侧：编译状态指示（编译中旋转 / 已同步耗时 `1.4s` / `N 个错误` 可展开面板）、手动重编按钮、引擎选择（`自动 (pdflatex)`）、可选护眼暗色滤镜开关（暗色模式下默认保持纸白阅读，支持一键切换柔和低对比度反色）。
4. **复用全部现有浮层与侧栏**：
   - PDF 划词抬手 → 复用同一套 `.ds-capsule`（`批注 | 标记 | 改写 ⌘K | 提问`）；
   - 点击 PDF 上已有批注高亮 → 复用 `FloatingCommentPopover`（单条直编自动保存）或联动右侧 `CommentRail`；
   - `CmdKPanel` 保持完全一致的流式改写与 Ask 问答体验，接受后写入目标子 `.tex` 并自动增量重编刷新 PDF。

---

## 6. 宿主 HTTP API 契约

严格遵守 `docs/STEP0-HOST-CONTRACT.md` 规范（Exact Path 匹配、仅限 `GET / POST`）：

| 方法 | 路径 | 职责与返回摘要 |
| :--- | :--- | :--- |
| `GET` | `/api/doc-studio/tex/project` | 探测主文件、候选主文件列表、`\input` 子文件依赖树、可用编译引擎（`latexmk` / `tectonic` / `existing-pdf`）、自动推断的 TeX 引擎（`pdflatex` / `xelatex`）与当前编译状态 |
| `POST` | `/api/doc-studio/tex/compile` | 触发增量编译（支持指定 `root` / `engine` / `force`），返回 `{ ok, pdfVersion, pageCount, engine, toolchain, durationMs, synctexReady, errors, warnings }` |
| `GET` | `/api/doc-studio/tex/pdf` | 下发当前最新编译产物 PDF 二进制（`application/pdf`、`ETag` 缓存校验、失败保留上一版） |
| `POST` | `/api/doc-studio/tex/synctex/forward` | 批量正向映射：`{ root, targets: [{ file, startLine, endLine }] }` → `{ hits: [{ page, rects }] }` |
| `POST` | `/api/doc-studio/tex/synctex/inverse` | 反向映射：`{ root, page, x, y, rect?, selectedText?, kind }` → `{ file, line, anchor?, envName? }` |
| `GET` | `/api/doc-studio/tex/pdf-worker.mjs` | 同源下发打包内置的 `pdf.worker.min.mjs` |
| `POST` | `/api/doc-studio/tex/project-annotations` | 一次汇总项目依赖树下所有 `.tex` 文件的 `threads` 与 `marks`，供 PDF 审阅态展示整篇论文统一批注流 |

---

## 7. 实施步骤与自动化验收标准

后续按以下 6 个独立可验证的步骤依次推进，每完成一步即补齐单测并通过真实 Chrome 验收：

### Step 1：后端 TeX 项目探测、零污染编译与日志解析（`packages/core/src/tex/`）
- 实现主文件探测、`\input`/`\include` 依赖树解析、中英文引擎自动识别（`pdflatex` / `xelatex`）、`latexmk` / `tectonic` / 已有 PDF 三级降级、独立缓存目录隔离、并发取消与 `-file-line-error` 解析。
- **验收**：用真实多文件英文论文夹具（含 `\input`、`\bibliography`、`booktabs`、自定义宏）与中文 `ctex` 夹具跑通单测，验证工作区目录编译前后 `git status` 为 0 新增垃圾文件。

### Step 2：纯 JS `.synctex.gz` 解析器与源码模糊对齐（`packages/core/src/tex/synctex.ts`）
- 实现纯 JS `.synctex.gz` 解析、正向批量查询、反向坐标查询、LaTeX 壳剥离文本对齐、以及 `\begin{figure|table|equation}` 环境块识别。
- **验收**：针对 Step 1 编译产出的真实 `.synctex.gz`，单测验证主文件与子章节的正反向映射精度、含 `\textbf`/`\cite` 的文本锚定命中率、以及图表块归属正确性。

### Step 3：宿主路由与客户端 Adapter 接入（`src/host/routes.ts` + `packages/editor/src/api.ts`）
- 注册第 6 节全部 7 个 Exact Path 路由；构建脚本打包 `pdf.worker.min.mjs` 并校验文件数与体积门禁；Playground Mock Adapter 提供可离线测试的示例 PDF + SyncTeX 夹具。
- **验收**：`src/host/host.test.ts` 补齐全部路由、路径安全边界与并发取消单测，`pnpm build` 产物门禁通过。

### Step 4：`PdfReviewView` 基础渲染、切换视图与编译报错容错
- 集成 `PDF.js`（懒加载 + 视口虚拟化 + HiDPI Canvas + TextLayer + AnnotationLayer）；在 `DocStudioView` 中为 `.tex` 开启 `PDF 审阅 | 源码编辑`（宽屏支持 `分栏`）；实现保存/外部改动防抖自动重编、保底不闪白与可点击错误面板。
- **验收**：真实 Chrome 端到端测试验证多页论文高清渲染、缩放、翻页、断语法错误时保留旧 PDF 且点击错误跳精确源码行。

### Step 5：PDF 双向跳转 + 原生划词/框选批注 + 全论文统一批注栏 + `⌘K`
- 接入双击 PDF ↔ 源码 SyncTeX 双向跳转；接入 PDF 文字划词胶囊（批注 / 三色荧光笔 / `⌘K`）与图表区域框选批注；接入全论文跨分章统一批注栏与 PDF 叠加高亮重绘。
- **验收**：真实 Chrome 自动化脚本复现「在 PDF 第 2 页划词写批注 → 落盘至子文件 `sections/method.tex` Sidecar → 切到源码态看到高亮 → 模拟外部 Agent 修改 `method.tex` → 源码 Diff 接受 → 自动重编后 PDF 保持页码并更新高亮」完整闭环，亮暗双色截图目视核验。

### Step 6：体验细节打磨（源码态轻度视觉降噪 + 文档与发布）
- 可选为 `.tex` 源码编辑态补齐轻度视觉增强（`\section`/`\subsection` 标题层级字号、自定义 `\newcommand` 数学宏自动注入 KaTeX 渲染）；
- 更新 `README.md` 与示例截图，跑完 `pnpm typecheck`、`pnpm test`、`pnpm build` 与真实 Chrome 回归套件后发版。

---

## 8. 自动化测试夹具规划

在开发 Step 1 时同步准备两套可一键复现的本地测试论文项目（不依赖外网，编译耗时 < 3s）：

1. **英文顶会多文件项目（主测场景）**：`main.tex` + `macros.tex`（自定义 `\newcommand`）+ `sections/intro.tex` + `sections/method.tex` + `tables/results.tex`（`booktabs` 跨列合并表）+ `refs.bib` + 矢量插图 + 多行 `align` 公式；
2. **中文 `xelatex` 最小验证项目**：`cn-main.tex`（含 `\usepackage{ctex}` 与中英混排公式），专门验证自动切换 `xelatex` 与中文文本层划词同步。
