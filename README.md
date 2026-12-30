# dsh-doc-studio

**Local-first AI 长文与论文审阅工作台（Markdown / LaTeX Review Workbench）。**

`dsh-doc-studio` 是面向 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai) 的原生「左对话、右文档」本地 Markdown（`.md`）与 LaTeX（`.tex`）写作审阅插件，同时打包独立 stdio MCP Server，可直接接入 **Claude Code / Codex** 等本地 Agent。

它坚持以**本地纯文本为唯一真相源**（100% 字节无损、零额外 Git Diff 噪音），把 **Cursor 式的局部掌控感**、**Notion 式的无边界浮动批注**、**面向长文的自适应修订对照（Prose-Aware Diff）**、**LaTeX 隔离编译与 PDF/SyncTeX 审阅**、**内置本地版本历史与手改偏好反馈**、**解耦 Tab 的显式追踪工作台（Watchlist）**，以及**区分「待改」与「参考信号」的五类荧光笔标记**，收拢进同一套清晰、直接、简单的本地工作台。

<p align="center">
  <img src="./docs/assets/preview-main.png" alt="主界面：本地 Markdown 即时渲染、Notion 式无边界浮动批注与三色荧光笔" width="100%" />
</p>
<p align="center">
  <img src="./docs/assets/preview-prose-diff.png" alt="面向长文的自适应修订对照：同屏自动区分局部微调与整段改写" width="100%" />
</p>

---

## 为什么做它：写作里的「掌控度」问题

高频用 AI 写技术专栏、方案或学术论文时，卡住人的往往不是写不出第一稿，而是第 2 轮到第 10 轮的精细打磨：模型的语感、节奏和判断边界依然很难与具体写作者自然对齐。

**全自动 Agent 模式并不必然优于编辑器协作，核心取决于你对这份文稿需要多高的掌控度。**

- **代码 IDE（Cursor / VS Code）**：局部改写和 Diff 很顺手，但面向代码行设计，缺少舒适的长文排版、批注流与按轮次过稿体验；
- **云文档 + MCP（飞书 / Notion）**：划词批注机制很有效，但纯文本与云端 Block 树来回转换易损（表格、公式、Mermaid 易变形），且本地图片、`.bib` 文献库与代码仓库全部断链；
- **正文内手写土标注**：留在本地，但污染正文和 Git 历史，缺少真正的修订对照与回滚安全网。

`dsh-doc-studio` 的出发点很克制：**把细粒度掌控权带回本地 `.md` 与 `.tex` 纯文本**——平时是一张安静的第一方写作画布，需要改稿时按掌控度在快慢两条路径之间自由切换。

| 能力维度 | 传统本地 MD 编辑器<br>（Typora / Obsidian） | 云文档 + MCP<br>（飞书 / Notion） | 代码 IDE / CLI<br>（Cursor / CC / Codex） | **dsh-doc-studio** |
| :--- | :---: | :---: | :---: | :---: |
| 本地纯文本无损 / 零 Git Diff 噪音 | 支持 | 不支持 | 支持 | **支持** |
| `.md`（公式 / 图表 / 本地图片）与 `.tex`（隔离编译 + PDF/SyncTeX 审阅） | 部分（缺 `.tex`） | 易失真 | 偏源码态 | **支持** |
| 无边界浮动批注 + 空行插入点批注 + 轮次归档 | 不支持 | 受限于同步 | 不支持 | **支持** |
| 面向长文的自适应修订对照与逐块原子回写 | 不支持 | 不支持 | 偏代码行 Diff | **支持** |
| 五类荧光笔标记（一键标「AI 味重 / 需重写」+ 正向品味与保护） | 不支持 | 不支持 | 不支持 | **支持** |
| 内置文档级版本历史（逐块捞回 + 项目里程碑 + 手改 Diff 反馈） | 有限 | 受限于平台 | 依赖手动 Git | **支持** |
| 原地 `Cmd+K` 局部改写、空行插入与只读提问 | 不支持 | 有限 | 支持 | **支持** |

---

## 核心机制

### 1. 快轨：原地 `⌘K` 秒级局部改写、空行插入与提问
不需要为了改半句话或补一段过渡去唤醒缓慢的完整 Agent：
- **选中即改 / 即问**：仅携带选区与前后各最多 30 行只读上下文（自动附带窗口内的荧光笔约束），不污染主聊天记录；流式输出直入红绿 Diff，`⌘↵` 采纳落盘、`Esc` 零残留回滚。
- **空行直接插入**：光标停在段间空行时浮出极淡的 `+ 批注 · ⌘K 插入` 提示（打字即消失），直接按 `⌘K` 或右键即可进入插入模式，原地生成过渡段或例子。
- **结构保护与模型选择**：`.tex` 下自动保护 `\cite{}`、`\label{}`、`\ref{}` 与公式定界符；`Ask` 模式纯只读渲染 Markdown + KaTeX，可复制、原地插入或存为批注。默认复用宿主模型，也支持 BYOK OpenAI-Compatible 端点兜底（`DSH_SECRET_DOC_STUDIO_API_KEY` / `DSH_DOC_STUDIO_API_KEY`）。

<p align="center">
  <img src="./docs/assets/preview-cmdk-insert.png" alt="光标停在空行直接按 ⌘K 原地生成过渡段" width="100%" />
</p>

### 2. 慢轨：Notion 式无边界浮窗、轮次批注流与空白处插入点
面向整篇结构调整与深度打磨，提供高语义密度的批注协作：
- **双态批注界面**：右侧列表栏默认收起，保持完整画布；点击正文亮黄高亮（`#f4c430`）或新建批注时，就近浮出无边界柔影小窗——单条未回复批注点开直接就是可编辑文本框（改完按 `Enter` 或点回正文自动保存，去掉多余二级菜单），输入框内禁用 `Esc` 退出以兼容中文输入法（统一用 `⌘.` 或「取消」退出）。需要通盘过稿、多选、翻归档或一键发送给 AI 时，展开右侧固定紧凑列表栏（独立滚动零脱节，长批注自动 5 行折叠限高不霸屏）。
- **空行插入点批注**：无需先选中已有文字，可在任意空行通过轻提示、右键或 `⌘⇧M` 添加 0 长度插入点批注，正文渲染为轻量「插入批注」胶囊，发给 Agent 时自动带上精确行号与前后文接缝锚点。
- **顺应「一轮一轮」节奏的自动归档**：点击「与 AI 讨论」只向左侧输入框注入精简指针（不塞爆聊天气泡）；AI 通过 `comments_reply` 回复后静默收拢为「AI 已处理」条带，审完本轮 Diff 或开启新一轮批注时自动归档进右上角抽屉（支持一键撤销与恢复）。
- **双存储驱动 + 三层模糊锚定**：默认 Sidecar 存储（`<workdir>/.ds-comments/<rel>.json`），正文零污染；支持一键无损互迁至安全整行块注释 Inline 模式。底层三层模糊锚定抗改写，失联批注保留而不静默丢弃。

### 3. 五类荧光笔标记（Marks）：待改标记与品味边界分流
审稿时有两类高频动作并不需要专门写一条长批注——一类是「**这里太 AI / 写得不好，直接改**」，另一类是「**这里一字不能动 / 写得好，照此风格来**」。荧光笔采用分组弹出菜单，划词点「标记」后**单击即标、无需打字**：

| 分组 | 类别 | 快捷键 | 视觉样式 | 给 AI 的语义 |
| :--- | :--- | :---: | :--- | :--- |
| **待改（明确修改项）** | **AI 味重** | `⌘⇧4` | 橙色波浪下划线 | 腔调空泛、端着或套话重，需改得自然具体（优先对齐「佳作」风格） |
| **待改（明确修改项）** | **需重写** | `⌘⇧5` | 琥珀色虚线下划线 | 表达不清、啰嗦或逻辑薄弱，需重新组织 |
| **参考信号（保护/风格）** | **保留** | `⌘⇧1` | 绿色实线下划线 | 原文一字不改，不顺手润色或精简 |
| **参考信号（保护/风格）** | **佳作** | `⌘⇧2` | 柔和淡紫荧光底色 | 认可的表达与语感节奏，新写内容照此风格 |
| **参考信号（保护/风格）** | **留意** | `⌘⇧3` | 蓝色虚线下划线 | 关键细节与数据口径，改写总结不得丢失 |

- **0 批注一键发给 AI 修改**：只要文中有荧光笔标记，底部会自动浮出轻量荧光笔浮岛（顶栏保持极简，适配笔记本屏幕）；存在「AI 味重 / 需重写」标记时可直接点 `发给 AI 修改 (N)` 批量派发给 AI 改写（也可在浮岛 `⋯` 一键「清空待改」），对应段落被真正改写落盘后自动清理该待改标记（仅周边文本微调时不会被误删）。
- 每条标记可附一句简短理由；底栏图例支持按类独立隐藏/显示（不影响发给 AI）。
- 改稿后唯一匹配自动跟随，近似或重复进入「待定位」供对照确认；另存新稿时可一键「从上一版带入荧光笔标记」。
- 通过 `Cmd+K`、讨论指针与 `marks_list` 三条通道透传给 AI。*(注：当前「保留」通过结构化提示词与修订对照把关实现，尚非底层写锁。)*

### 4. 面向长文的修订对照（Prose-Aware Diff）与一步到位落盘
- **预览模式两阶段自适应 Diff**：先按自然块（段落、标题、列表、代码块、公式、表格）对齐，多段连改用二元词相似度 DP 配对，绝不跨段乱拉单字；块内先吞并 1～3 字零碎相同岛并守护行内 Markdown 语法边界——**轻度微调**展示干净的行内词级 `<del>`/`<ins>`，**中重度大改及代码块/公式/表格**自动切换为「原文（淡红）/ 新版（淡绿）」上下整段对照。
- **编辑模式双层柔底 Diff**：基于 `@codemirror/merge` 的块级审阅采用 GitHub / Cursor 风格双层柔底色（无删除线打架）并带「原文」徽标，单行小改保留行内划删与下划线。
- **统一分段胶囊 & 一步到位提交**：编辑态与预览态统一采用轻量分段胶囊 `✓ 接受 | ✕ 放弃`；点「全部接受 / 全部放弃」或点完最后一块立即原子落盘、推进后端基线并退出审阅。
- **6 步文件监听与三方合并安全网**：监听目录防 `.tmp + rename` 原子替换、SHA-256 纯内容哈希、自写回声过滤、未保存脏编辑触发 `node-diff3` 三方合并与冲突横幅保护；规范化绝对路径唯一基线 + SSE 缓冲清理，杜绝重开文件回弹未合并状态。

### 5. 双格式统一：Markdown 即时渲染 + LaTeX 隔离编译与 PDF/SyncTeX 审阅
- **Markdown（`.md`）**：支持编辑（Live Preview）/ 预览 / 源码三态切换，内置 KaTeX 公式、Mermaid 图表与**本地相对/绝对路径图片即时渲染**（通过只读接口 `GET /api/doc-studio/asset`，支持 `ETag / 304` 条件缓存、图片后缀白名单与 SVG 沙箱）；支持**剪贴板截图粘贴与 Finder 拖拽插图**，自动原子落盘到文档同级 `.assets/` 并插入 Markdown/LaTeX 语法。
- **长文与长论文流畅滚动架构**：PDF 审阅内置离屏 Canvas/TextLayer 双预算 LRU 驻留（128 MiB 预算 + 分配前预留 + 8M 单页像素上限）、双队列优先级调度与高速滚动文字层暂挂；编辑器共享视口公式扫描、KaTeX/Mermaid/Table LRU 缓存与图片尺寸缓存，上下快速往返滑动不再反复白屏重绘。
- **LaTeX（`.tex`）PDF 审阅工作台**：
  - **默认秒开源码 + 三视图切换**：打开 `.tex` 默认进入轻量 **源码** 视图（零冷编卡顿，看正文与 Diff 更直观），随时一键切换 **PDF 审阅** 或 **宽屏分栏**；自动识别多文件论文根文件（`% !TEX root`、`\documentclass`、`\input`/`\include` 依赖树）与中英文引擎（`pdflatex` / `xelatex` / `lualatex`），顶栏可直接切换分章 `.tex` 文件。
  - **按需低优先级后台编译与零污染隔离**：默认手动编译（按 `⌘B` 或点「编译」自动保存并在后台低优先级编译，期间不阻塞阅读与编辑，可随时精确取消；也支持在菜单切为「保存时自动编译」）；自动探测本地 `latexmk`（默认带 `-no-shell-escape -norc` 与最小环境变量白名单，防止不可信 `.latexmkrc` 执行）或 `tectonic`，所有 `.aux`/`.log`/`.bbl`/`.pdf`/`.synctex.gz` 产物隔离在持久化缓存目录（**不向论文仓库写任何临时文件**）；编译出错时源码与 PDF 视图均提供可直跳行号的错误抽屉与「发给 AI 修复」，并保留上一份可用的 `last-good.pdf`。
  - **纯 JS SyncTeX 双向定位与 PDF 原生批注**：支持源码光标 `⌘⇧J` 定位 PDF、PDF 双击回跳精确 `.tex` 行，以及直接在 PDF 上划词添加批注/荧光笔/触发 `⌘K`，或框选图表/公式区域添加区域批注；整篇论文各子文件的批注与标记自动聚合到 PDF 视图中，重编译后随最新 SyncTeX 坐标刷新。

<p align="center">
  <img src="./docs/assets/preview-dark-latex.png" alt="暗色主题下的 LaTeX 论文审阅：KaTeX 公式、保留保护引用与浮动批注" width="100%" />
</p>

### 6. 内置本地版本历史、手改偏好反馈与文件快捷操作
单文档原地反复覆盖改稿不能没有安全网，同时人类手动修改的轨迹本身也是教会 AI 对齐风格的高价值信号：
- **随项目目录落盘的轻量版本库**：快照以内容寻址 gzip 对象存储在 `<workdir>/.ds-comments/.history/`（自动与评论监听隔离，不触发无谓重刷），在首次打开、手动保存、`⌘K` 改写、外部 AI 覆盖和恢复前自动留痕；手动小改动在窗口期内自动合并去噪，保留策略自动清理久远自动快照并永久保留置顶里程碑。
- **整篇回滚 + 逐块捞回 + 项目里程碑**：点开右上角时钟图标即可查看时间线与 `+N / -M` 变更统计；点击任意历史快照进入红绿对比模式，既可**整篇恢复**或**另存独立副本**，也能点击单块 `↩ 恢复此块` 只把某一段旧表述捞回当前稿（恢复前强制生成 `恢复前备份`，对比态禁止误按 `⌘S` 写盘）；多文件 `.tex` 论文支持一键创建/恢复跨文件项目里程碑。
- **人类手改反馈与偏好蒸馏闭环**：
  - 每次发给 AI 的批注/标记指针末尾自动附带「自上次 AI 修改后你直接手改的变更」——小幅实质性改动直接内联精简 diff 供 AI 对齐口吻，大改动附带按需调用 `doc_history_read` 的轻量提示；也可在历史对比条或时间线一键点击 **「发差异给 AI」** 直接发送精简 unified diff。
  - 历史面板底部提供 **「总结我的改稿偏好」** 入口，引导 AI 结合 `doc_history_edit_pairs`（自动抽取「AI 原稿 → 人类手改」成对段落并过滤拼写噪声）与 `marks_list` 提炼可复用的个人去 AI 味写作规范。
- **溢出菜单 `⋯` 文件快捷操作**：一键「在 Finder / 文件管理器中显示」、「用默认应用打开」、定位编译后的 PDF，以及复制完整路径、相对路径与 `file://` 文档链接。

### 7. 审阅工作台、显式追踪（Watchlist）与笔记本小屏浮层设计
面向多文件论文与长文组合写作，把「打开 Tab」与「追踪基线」彻底解耦，避免笔记本顶栏被十几个横向 Tab 撑爆：
- **显式可视化追踪清单**：在顶栏眼睛开关或左侧文档树中显式追踪单个 `.md / .tex` 文件或整个目录（持久化于 `.ds-comments/.watchlist.json`，支持目录规则下单独排除单个文件、损坏自动备份恢复）；即便不打开对应 Tab，后端也复用共享目录 watcher 静默保留基线、发现目录内 AI 新建文档，并汇总为按紧迫度排序的「待审阅 / 追踪中」竖向队列。
- **浮动竖向工作台 + 单 Tab 内秒切**：按 `⌘\`（或点顶栏最左图标）随时滑出左侧浮动竖向文档栏（也可通过右侧栏 `+ → Doc Studio` 打开完整工作台页）；单击文档在当前 Tab 内复用同一 CodeMirror 实例秒切并保留各自滚动/光标位置、同步更新 Tab 标题，按 `⌘ + 点击` 可新开独立 Tab；审完一份文件的外部 Diff 后平滑提示「审阅下一份」，支持一键打包多份带批注文档发给 AI。
- **双侧对称浮层抽屉**：在笔记本屏宽（`< 1040px`）下，左侧文档栏与右侧评论栏 / 历史栏默认以半透明浮层展开、绝不挤压正文；正文拖选文字不误关、普通单击与分层 `Esc` 轻收起，宽屏支持显式固定（Pin）。
- **按需温和接管左键打开**：升级后默认保持原有习惯不侵入原生预览；随时可在 `⋯` 菜单手动开启「左键默认用 Doc Studio 打开 .md / .tex」（有未保存修改时自动保护不误切），并随时可一键「在原生预览中打开」。

---

## 快捷键速查

| 快捷键（macOS） | 功能 |
| :--- | :--- |
| `⌘\` | 展开或收起左侧浮动竖向文档与追踪工作台 |
| `⌘⇧M` | 为当前选区或空行插入点添加批注 |
| `⌘⇧1` / `⌘⇧2` / `⌘⇧3` | 添加参考信号型荧光笔（保留 / 佳作 / 留意） |
| `⌘⇧4` / `⌘⇧5` | 添加待改型荧光笔（AI 味重 / 需重写） |
| `⌘K` | 打开选区改写 / 空行插入 / 提问浮层（审阅态 `⌘↵` 采纳、`Esc` 回滚） |
| `⌘B` | LaTeX 视图中保存并触发低优先级后台编译 PDF |
| `⌘⇧J` | LaTeX 源码视图中将当前光标行 SyncTeX 定位到 PDF |
| `⌘.` | 在批注 / 荧光笔 / `⌘K` 输入框内取消或关闭（`Esc` 留给中文输入法） |
| `⌥[` / `⌥]` | 在列表中跳转到上一条 / 下一条未解决批注 |
| `⌘S` | 保存文档并刷新审阅基线（历史对比态自动保护不误写） |

---

## 快速开始

### 方式一：安装到 DeepSeek Harness（推荐，完整「左对话、右文档」体验）

`dsh-doc-studio` 已作为精简运行时包发布到公开 npm，支持所有设备直接填包名安装并按版本号一键更新。

#### A. 在图形界面直接输入包名安装（最省事，支持直接更新）

1. 打开 DeepSeek Harness（或 DS Bot）的 **「Settings → Plugins → Add plugin（添加插件）」**，类型选择 **DSH / Bot package**。
2. 在输入框中直接填写包名：
   ```text
   dsh-doc-studio
   ```
   点击安装并**重启 DSH** 生效。以后发布新版本时无需再复制链接，直接在插件管理页检查并点击更新即可。

#### B. 通过命令行安装 / 更新

```bash
# 按需将 web 替换为你实际使用的 profile 名称（如 desktop / ds-bot）
dsh plugin --profile web add dsh-doc-studio
```

#### C. GitHub Release 直链 / 离线包 / 源码软链（备选）

- **GitHub Release 固定最新版直链**（无需 npm 镜像时使用）：
  ```text
  https://github.com/context-overflow/dsh-doc-studio/releases/latest/download/dsh-doc-studio-latest.tgz
  ```
  或锁定版本直链：
  ```text
  https://github.com/context-overflow/dsh-doc-studio/releases/download/v0.5.1/dsh-doc-studio-0.5.1.tgz
  ```
- **离线安装**：从 [GitHub Releases](https://github.com/context-overflow/dsh-doc-studio/releases) 手动下载 `dsh-doc-studio-0.5.1.tgz`，将本地绝对路径填入插件输入框或传给 `dsh plugin add`。
- **本地开发热更新**：拉取源码并执行 `pnpm build` 后，填入 `link:/path/to/dsh-doc-studio/release/dsh-doc-studio` 安装软链；后续每次 `pnpm build` 都会就地刷新目录内容，无需卸载重装。

> **提示**：仓库源码为 monorepo 结构，完整运行产物已精简打包进 npm 包与 Release 的 `.tgz`（仅含 17 个运行时文件），**请勿直接填写 `github:context-overflow/dsh-doc-studio` 源码地址安装**。

#### 安装后开始审阅

- 点击普通 Markdown / LaTeX 文件时默认继续沿用宿主预览；可在文件右键菜单选择 **「用 Doc Studio 审阅」**、点右侧栏 **`+ → Doc Studio`** 打开文档与追踪工作台，或在插件右上角 `⋯` 菜单手动开启 **「左键默认用 Doc Studio 打开」**。

### 方式二：接入外部 Claude Code / Codex（独立 stdio MCP）

核心服务与 DSH 解耦，外部 CLI Agent 可通过标准 stdio MCP 读写同一套批注与荧光笔标记：

```bash
pnpm install --frozen-lockfile
pnpm --filter @dsh-doc-studio/core build
```

在 Claude Code / Codex 的 MCP 配置中注册 `bin/dsh-doc-studio-mcp.mjs`：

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

暴露 9 个扁平 JSON Schema 工具：`comments_list`、`comments_reply`、`comments_resolve`、`comments_add`、`marks_list`、`doc_history_list`、`doc_history_read`、`doc_history_edit_pairs`、`open_review_studio`（可在任意本地浏览器自动拉起独立 Web 审阅工作台）；也可直接运行 `npx -y dsh-doc-studio <file.md|file.tex>` 脱离 DSH 使用。配套审阅行为规范见 [`skills/doc-review/SKILL.md`](./skills/doc-review/SKILL.md)。

### 方式三：本地 Playground 零宿主预览 / 源码开发

无需安装 DSH，可直接在浏览器中体验完整编辑器与交互（需要 Git、Node.js 24+ 与 pnpm 11+）：

```bash
git clone https://github.com/context-overflow/dsh-doc-studio.git
cd dsh-doc-studio
pnpm install --frozen-lockfile
pnpm playground:dev
```

<details>
<summary>开发者常用命令（类型检查 / 测试 / 打包插件）</summary>

```bash
pnpm typecheck   # 校验 core / editor / playground / host / client 全部 TS 工程
pnpm test        # 运行全部自动化测试
pnpm build       # 构建全部产物并就地更新 release/dsh-doc-studio/ 及 .tgz 包
```

</details>

---

## 架构原则与诚实边界

- **纯本地纯文本优先**：单核 CodeMirror 6（Obsidian / Overleaf 同款路线），基于 Decoration 实现无损 Live Preview，规避富文本 AST 往返序列化污染，全量 MIT / Apache-2.0 开源依赖（零闭源 Pro 锁定）。
- **Harness-First + MCP 双壳解耦**：不重造多步 Agent Loop，不绑定单一模型。完整系统架构、同步状态机与契约见 [`docs/architecture.md`](./docs/architecture.md) 与 [`docs/STEP0-CONTRACT.md`](./docs/STEP0-CONTRACT.md)。
- **明确不做（Non-Goals）**：不做云端账号与云同步、不做多人实时协同（CRDT）、不做全仓库代码重构 Agent。

## Roadmap 与反馈

- 将与宿主无关的 `core` + `editor` 封装为独立本地 Web 工作台（`npx dsh-doc-studio`），方便非 DSH 用户配合 Claude Code / Codex 零门槛使用
- 针对不可信外部 LaTeX 项目的操作系统级进程沙箱隔离与 PDF 超链接/交叉引用跳转增强

欢迎在 [GitHub Issues](https://github.com/context-overflow/dsh-doc-studio/issues) 分享真实长稿与论文写作中的卡点、功能建议或 Bug 复现。

---

## License

[MIT](./LICENSE)
