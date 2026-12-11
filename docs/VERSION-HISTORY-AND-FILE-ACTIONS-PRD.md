# `dsh-doc-studio` 内置版本管理与文件快捷操作功能需求与架构设计文档（PRD）

> 版本：v1.0 · 目标版本：`v0.4.x`
> 适用范围：Markdown (`.md`) 与 LaTeX (`.tex` 单文件及多文件项目)

---

## 1. 背景与核心痛点

### 1.1 为什么需要内置版本管理
`dsh-doc-studio` 的核心协作范式是**原地单文件持续演进**：批注侧车（`.ds-comments/`）的模糊锚点、荧光笔标记、AI 外部变更 Diff 审阅、以及 LaTeX 的 SyncTeX 双向定位都强绑定在同一个文件路径上。用户不便再沿用传统的「手动拷贝 `v1.md` / `v2_final.md` / `v3_final_fixed.md`」备份习惯。

这带来一个真实痛点：
- 当 AI Agent 直接覆写整篇文档、连续多轮修改、或者用户点完「全部接受」并关闭页面后，内存里的 `approvedBaselineText` 随之消失，无法找回早前的版本或某一段被改坏的论述；
- 许多写作/科研目录并非 Git 仓库；即便处于 Git 仓库中，高频自动 commit 也会严重污染真实分支历史，不符合日常写作心智。

### 1.2 为什么需要补齐次级菜单（`⋯`）文件快捷操作
目前顶部工具栏右侧的 `⋯` 次级菜单（`packages/editor/src/components/DocStudioView.tsx`）仅包含「源码模式」「从上一版带入荧光笔标记」「批注存储」三项。在实际写作与协作中，用户频繁需要：
- 快速在系统文件管理器（Finder / 资源管理器）中定位当前文件（以便拖拽发送、上传或外部查看）；
- 复制当前文档的完整路径、相对路径或 `file://` 文档链接（方便贴给终端、笔记或对话）；
- 用系统默认应用打开当前文件（或在 LaTeX 模式下定位已编译好的 PDF）。

### 1.3 设计原则
1. **轻量、零外部依赖**：不依赖 Git，不引入数据库，纯 Node.js 标准库（`node:zlib` + `node:crypto` + `node:fs/promises`）实现。
2. **零新增隐藏目录**：复用项目已有的 `.ds-comments/` 隐藏目录（存放在 `.ds-comments/.history/`），工作区文件列表与 `.gitignore` 规则零新增负担。
3. **网盘同步友好（OneDrive / iCloud 安全）**：内容块采用不可变单文件，索引采用按文档拆分的轻量追加日志，避免多端同步覆盖冲突。
4. **复用成熟交互，不凭空自造 UI**：右侧栏复用现有批注栏槽位做「批注 / 历史」切换；Diff 对比与逐块捞回直接复用现成的 `@codemirror/merge` `unifiedMergeView`（遵循 Overleaf History / Notion Page History / VS Code Local History 的成熟范式）。
5. **回滚本身永远安全可逆**：任何「恢复历史版本」操作在写入磁盘前，强制先为当前版本留下一张 `pre_restore` 快照。

---

## 2. 功能一：内置轻量版本管理（Local Version History）

### 2.1 存储结构设计（跟着项目文件夹走）

全部历史数据存放在 `<workdir>/.ds-comments/.history/` 下：

```text
<workdir>/
  .ds-comments/
    sections/method.tex.json        # 既有批注与标记 sidecar（不变）
    .history/
      objects/
        a1/
          a1b2c3d4...64hex.gz       # 不可变内容块：gzip 压缩的 UTF-8 正文，写一次永不修改
      docs/
        <docKey>.jsonl              # 单文档快照事件流（每行一条 JSON 记录，只追加，定期安全压缩）
      milestones.jsonl              # 项目级里程碑索引（主要用于 LaTeX 多文件项目，可选）
```

**关键设计细节：**
- **`docKey` 计算**：`sha256(toPosix(relFile)).slice(0, 16)`，与操作系统路径大小写、嵌套层级解耦；记录体内部仍保存明文 `file: toPosix(relFile)`（相对路径，不存绝对路径），因此整个项目文件夹改名、拷贝、换电脑或经 OneDrive/iCloud 同步后历史依然完整有效。
- **内容去重与体积控制**：按正文 `sha256` 寻址到 `objects/<xx>/<sha256>.gz`。相同内容绝不重复落盘；gzip 压缩后，一篇 50 KB 的论文留存 80–100 个版本通常总占用 < 1 MB。
- **与 `DocSyncEngine.watchComments()` 的隔离**：
  - 现有 `packages/core/src/sync/engine.ts` 中的 `watchComments()` 会递归监听 `.ds-comments/` 下的所有 `.json` 文件并广播 `comments` 事件。
  - `.history/` 目录同时采取**双重防护**：
    1. 在 `watchComments()` 中显式忽略路径段包含 `.history` 的一切变更；
    2. 历史目录内部仅使用 `.gz` 与 `.jsonl` 后缀，永不写入 `.json` 文件。
- **并发与原子性**：
  - `objects/<xx>/<sha256>.gz` 使用 `tmp + rename`（若目标已存在则直接跳过写入），天然幂等；
  - `docs/<docKey>.jsonl` 写入受与 `CommentService` 一致的 per-file 串行队列 + 轻量文件锁保护，避免并发交错写坏行。

### 2.2 快照数据模型（`packages/core/src/history/types.ts`）

```ts
export type SnapshotReason =
  | "initial"        // 首次打开文档或首次纳入历史时建立基线
  | "pre_external"   // 外部（Agent/其他编辑器）覆写磁盘前自动抢救留档
  | "external"       // 外部覆写后的磁盘状态
  | "sync_resolved"  // 人类在外部变更 Diff 中审阅完成（接受/部分接受）后留档
  | "ai_edit"        // 通过 ⌘K 或建议应用写入前/后留档
  | "manual"         // 人工编辑保存（按时间窗口节流合并）
  | "pre_restore"    // 执行历史回滚（整篇或逐块）前强制备份当前正文
  | "milestone";     // 人类手动创建的命名里程碑（永久保留）

export interface SnapshotEntry {
  /** 稳定短 ID，例如 snap_... */
  id: string;
  /** 工作区相对 POSIX 路径 */
  file: string;
  /** 正文 SHA-256，对应 objects/<hash[0..2]>/<hash>.gz */
  contentHash: string;
  /** 正文字节数（UTF-8） */
  bytes: number;
  /** 总行数 */
  lines: number;
  /** 相对上一条快照的行级增删统计 */
  addedLines: number;
  removedLines: number;
  /** 触发来源 */
  reason: SnapshotReason;
  /** ISO-8601 时间戳 */
  createdAt: string;
  /** 是否为里程碑（置顶且不参与自动淘汰） */
  pinned?: boolean;
  /** 可选命名标签，如「初稿完成」「发导师前」「Rebuttal R1」 */
  label?: string;
  /** 项目级里程碑分组 ID（如 LaTeX 多文件一键里程碑） */
  groupId?: string;
}
```

> 关于批注与标记的兼容策略：恢复历史正文时，现有 `.ds-comments/<file>.json` 里的批注与荧光笔标记保持不动，并由 `FuzzyAnchorEngine` 自动按正文重锚（未变化的段落锚点无缝延续，已删段落自动标记待定位），避免回滚正文导致批注丢失。

### 2.3 自动捕获策略与触发矩阵

相比通用编辑器只能在 `Cmd+S` 时盲存，`dsh-doc-studio` 掌握每一次改动的完整语义，在以下时机自动留档：

| 触发场景 | 挂载位置 | 拍摄内容 | 节流 / 去重规则 |
|---|---|---|---|
| **首次打开 / 磁盘与最新快照不同** | `CommentService.loadDoc()` | 当前磁盘正文（`initial` 或 `external`） | 若最新快照 `contentHash` 已与磁盘一致，直接跳过 |
| **外部直接修改磁盘（如 Agent 写盘）** | `DocSyncEngine` 检测到 `diskHash !== diskShadowHash` | **先拍**改前的 `diskShadowText`（`pre_external`），**再拍**改后的 `diskText`（`external`） | 若 `diskShadowHash` 已在最新快照中，则跳过 `pre_external`；确保连续多轮外部覆写每一轮都留档 |
| **人类审阅外部 Diff 完成** | `CommentService.resolveSync()`（`remainingChunks === 0`） | 审阅后的最终落盘正文（`sync_resolved`） | 与最新快照 hash 相同则跳过 |
| **⌘K 行内改写 / 应用批注建议** | `CommentService.applyRevision()` | 写入前确保旧版已快照，写入后拍 `ai_edit` | 同 hash 去重 |
| **人工编辑保存（`Cmd+S`）** | `CommentService.saveDoc()` | 当前保存正文（`manual`） | **时间窗口合并**：若距上一条非 pinned `manual` 快照不足 **5 分钟** 且变更行数 `< 30` 行，则更新该条（或跳过中间碎点），避免时间线被连续保存刷屏；首次手动保存始终立即记录 |
| **执行历史恢复前** | `HistoryService.restore()` | 强制先对当前磁盘正文拍 `pre_restore` | 永不跳过（除非与最新快照同 hash） |
| **手动打里程碑** | UI 点击「存为里程碑」 | 当前正文（`milestone`，`pinned: true`，带用户备注） | LaTeX 多文件项目默认提供「仅当前文件 / 整个 LaTeX 项目（主文件 + 全部 `\input` 子文件）」选项，项目级用同一 `groupId` 关联 |

### 2.4 自动清理与保留策略（Retention & GC）

- **默认保留上限**：单文档保留最近 **80 条普通快照**（且 30 天内不淘汰前 20 条）；所有 **`pinned: true` 的里程碑永久保留**，绝不自动删除。
- **对象垃圾回收（GC）**：当单文档索引触发裁剪或用户手动删除某条快照时，延迟扫描工作区下仍在引用的 `contentHash` 集合，清理孤立的 `.gz` 文件（保守起见仅清理 24 小时前创建的未引用对象，避免与网盘同步竞态）。
- **单文件体积护栏**：超过 10 MB 的异常大文本不自动拍快照（返回提示而非阻塞保存）。

### 2.5 两种恢复方式与交互设计

#### A. 入口与右侧历史抽屉（零额外弹窗）
- 顶部工具栏在「批注栏」图标旁增加一个轻量的 **「历史」时钟图标按钮**（支持显示快照总数或当前处于对比状态的高亮态）。
- 点击后复用右侧栏槽位（与现有批注栏互斥切换，不额外挤压编辑区宽度；窄屏自动浮层覆盖）。
- 历史面板顶部包含：
  - 简洁标题「版本历史」+ 关闭按钮；
  - 一键操作按钮 **「+ 存为里程碑」**（点击弹出轻量单行输入框填备注，回车保存；若当前是 LaTeX 多文件项目，附带一个默认勾选的复选框「包含整个论文项目全部 N 个 `.tex` 文件」）；
  - 筛选切换：`全部` / `★ 里程碑`。
- 列表按日期分组（今天 / 昨天 / 具体日期），每条卡片展示：
  - 时间（如 `14:22` · `10 分钟前`）；
  - 语义来源徽章（`AI 改写前`、`外部变更`、`⌘K 改写`、`已审阅`、`手动编辑`、`恢复前`、`★ 里程碑`）；
  - 变更统计胶囊（`+42` 绿 / `-18` 红）；
  - 里程碑备注（若有），悬停提供 `★ 标为里程碑 / 取消置顶`、`重命名标签` 轻操作。

#### B. 主编辑区对比视图：整篇回滚 + 逐块捞回
点选任意历史条目，主编辑区进入 **历史对比模式（History Compare Mode）**（若文档当前有未保存的本地脏编辑或正在进行外部变更审阅，先温和提示用户保存/完成审阅后再进入对比）：

1. **视觉方向与 Diff 语义**（与 `git diff <历史版> <当前版>` 保持一致，零心理反转）：
   - 复用 `packages/editor/src/extensions/merge-diff.ts` 中的 `unifiedMergeView`：
     - `original` = **选中的历史版本**（红色背景块标注「历史版本」，展示后来被删改掉的旧内容）；
     - `doc` = **当前版本**（绿色背景块展示后来新增的内容）。
   - 若当前是 LaTeX 文件处于纯 PDF 审阅态，点选历史条目时自动切到源码视图展示文本 Diff（退出历史对比时恢复原视图模式）。
2. **顶部历史对比条（`ds-history-bar`）**：
   - 左侧展示当前对比信息：`历史对比 · 14:22（AI 改写前）↔ 当前版本 · 共 N 处差异`；
   - 导航按钮：`‹ 上一处` / `› 下一处`；
   - 主操作按钮组：
     - **整篇恢复此版本**：将整篇文档恢复为所选历史版本（后端先自动拍 `pre_restore` 快照，再原子写盘并刷新基线与批注锚点；若是 LaTeX 项目级里程碑，弹出轻确认可选「仅恢复当前文件」或「恢复该里程碑的全部子文件」）；
     - **应用已选恢复（N 处）**：仅在用户通过逐块按钮捞回至少 1 处内容时高亮可点，将当前编辑器里挑出来的最终结果写回磁盘（同样先自动拍 `pre_restore` 快照）；
     - **另存为副本**：在同目录导出只读备份文件（默认命名 `<stem>.<YYYYMMDD-HHmm>.<ext>`，冲突时自动递增序号，明确提示已导出路径，绝不覆盖原文件）；
     - **退出对比**：放弃未应用的逐块挑选，恢复正常编辑/阅读态。
3. **逐块捞回（Chunk Pick-back）**：
   - 在历史对比模式下，`MergeDiffController` 的每个差异块按钮文案切换为更贴合历史场景的语义：
     - **`↩ 恢复此块`**（触发 `rejectChunk`，直接把该块恢复为历史版本内容，留在内存草稿中等待确认）；
     - **`保留当前`**（触发 `acceptChunk`，保持当前版本内容并收起该块高亮）。
   - 注意：**逐块点击期间绝不直接改磁盘**！所有挑选都在本地暂存，用户看到满意后再点顶部「应用已选恢复」才真正落盘（并自动留 `pre_restore` 快照）；随时点「退出对比」则毫发无损回到当前文档。

### 2.6 AI / MCP 只读集成（可选增强，安全隔离）

在 `packages/core/src/tools.ts` 中新增 2 个严格 flat-schema 的**只读**工具（同样共享给 DSH `ctx.tools` 与 stdio MCP）：
- `doc_history_list({ workdir?, file, limit?, milestonesOnly? })`：列出文档的历史快照元信息（时间、来源、增删行数、里程碑标签）。
- `doc_history_read({ workdir?, file, snapshotId, diffWithCurrent? })`：读取某条快照的内容，或直接返回它与当前正文的统一 diff 文本（方便用户对 AI 说「对比半小时前那版，看看删掉了哪些论证」）。

**安全约束**：不向 AI 暴露 `restore` 或 `delete` 工具，历史回滚与删除严格仅限人类在 UI 中操作。

---

## 3. 功能二：次级菜单（`⋯`）文件快捷操作

### 3.1 菜单布局升级

升级 [`packages/editor/src/components/DocStudioView.tsx`](../packages/editor/src/components/DocStudioView.tsx) 右上角的 `⋯` 菜单，按清晰分组排列（带细分割线，避免杂乱）：

1. **文件操作（新增，置顶）**
   - **`在 Finder 中显示`**（自动按平台适配文案：macOS 显示「在 Finder 中显示」，Windows 显示「在资源管理器中显示」，Linux 显示「在文件管理器中显示」）
   - **`用默认应用打开`**（方便快速用外部编辑器 / Typora / Preview 打开）
   - *(仅 `.tex` 且已有编译 PDF 时显示)* **`在 Finder 中显示编译 PDF`**（先将隔离目录中的最新 PDF 拷贝到临时可读目录或直接用系统文件管理器定位，方便用户直接拖拽发邮件/投稿；若用户更偏好直接用系统预览打开，可同步提供或直接 `open -R` 定位）
   - **`复制完整路径`**（绝对路径，如 `/path/to/paper/sections/method.tex`）
   - **`复制相对路径`**（工作区相对路径，如 `sections/method.tex`）
   - **`复制文档链接`**（标准 `file:///...` 编码后的 URI）
2. **视图与标记（既有，保留）**
   - `源码模式`（仅 `.md`）
   - `从上一版带入荧光笔标记`
3. **批注存储（既有，保留）**
   - `Sidecar（独立文件）` / `Inline（写入正文）`

> 每次点击「复制...」或「在 Finder 中显示」后，菜单自动收起，并在工具栏或右下角展示 1.8 秒的轻量状态提示（例如 `已复制完整路径`、`已在 Finder 中显示`），无侵入弹窗。

### 3.2 跨平台与安全实现细节

- **路径解析统一由 Host 返回，前端不自行拼接 `file://`**：
  - 既有 `/api/doc-studio/doc` 响应或新增轻字段（或按需）可直接使用 `workdir + relFile`；为了确保符号链接与 Windows 路径分隔符 100% 准确，Host 在 `loadDoc` 返回或通过专门的 `fileInfo` 中提供规范化后的 `absPath` 与 `fileUrl`（通过 `node:url#pathToFileURL(absPath).href` 生成，自动正确处理中文和空格编码）。
- **系统文件管理器唤起（`POST /api/doc-studio/file/reveal`）**：
  - 入参：`{ workdir?, file, action: "reveal" | "open", target?: "doc" | "pdf" }`
  - 安全校验：
    1. `target === "doc"` 时严格调用 `resolveDocPath(root, file)`，验证文件位于工作区内且存在；
    2. `target === "pdf"` 时仅允许定位 `TexRouteRuntime` 管理的当前项目最新合法编译产物 `pdfPath`（不接受任意客户端路径）；
    3. 全程使用 `child_process.execFile`（**严禁 `exec` / shell 拼接**），彻底杜绝路径含空格、引号或特殊字符引发的命令注入：
       - `darwin`：`reveal` → `open -R <absPath>`；`open` → `open <absPath>`
       - `win32`：`reveal` → `explorer.exe /select,<absPath>`；`open` → `rundll32.exe url.dll,FileProtocolHandler <absPath>`（或 `cmd /c start "" <absPath>`，仅传已校验的本地绝对路径）
       - `linux`：`reveal` → `xdg-open <dirname(absPath)>`；`open` → `xdg-open <absPath>`
- **Playground / 浏览器离线模式降级**：
  - 剪贴板复制使用 `navigator.clipboard.writeText`（附带 `execCommand("copy")` 兜底）；
  - 离线 Mock Adapter 下点击「在 Finder 中显示」时友好提示「本地桌面版 DSH 环境下可用」。

---

## 4. Host HTTP 路由与客户端 Adapter 契约

延续 `docs/STEP0-HOST-CONTRACT.md` 的精确路径约束（仅 `GET` / `POST`），新增以下精确路由（位于 `/api/doc-studio` 前缀下）：

| 方法 | 路径 | 用途 |
|---|---|---|
| `GET` | `/api/doc-studio/history/list` | 列出单文件历史快照列表（支持 `?workdir&file&limit&milestonesOnly`） |
| `GET` | `/api/doc-studio/history/snapshot` | 读取单条快照完整正文及元信息（`?workdir&file&snapshotId`） |
| `POST` | `/api/doc-studio/history/milestone` | 创建手动命名里程碑（支持单文件或 LaTeX 项目级 `includeTexProject?: boolean`） |
| `POST` | `/api/doc-studio/history/update` | 更新快照 `pinned` 状态或修改 `label` |
| `POST` | `/api/doc-studio/history/restore` | 恢复整篇快照或提交逐块挑选后的合并正文（自动先存 `pre_restore` 快照并更新同步基线） |
| `POST` | `/api/doc-studio/history/export` | 将某历史快照另存为同目录副本（不覆写原文件，返回新相对路径） |
| `POST` | `/api/doc-studio/file/reveal` | 在 Finder / 资源管理器中显示或用系统默认应用打开当前文档 / 编译 PDF |

> 同时在 `GET /api/doc-studio/doc` 的返回体中补充只读字段 `absPath: string` 与 `fileUrl: string`（向后兼容可选字段），让前端复制完整路径与 `file://` 文档链接零延迟、无需额外往返请求。

---

## 5. 模块拆分与代码改动清单

1. **Core 历史引擎（`packages/core/src/history/`）**
   - `types.ts`：快照/里程碑 Schema（Zod 校验）与类型定义
   - `store.ts`：`.ds-comments/.history/` 不可变 `.gz` 对象库 + `.jsonl` 索引读写 + 节流合并 + 保留策略与 GC
   - `diff-stats.ts`：轻量行级 `+added / -removed` 计算与统一 diff 输出（用于列表统计和 MCP 只读工具）
   - `service.ts`：`HistoryService`（自动快照入口、里程碑创建、单文件/LaTeX 项目级恢复、导出副本、只读 diff）
   - `index.ts`：统一导出
2. **Core 集成点**
   - `packages/core/src/sync/engine.ts`：`watchComments()` 忽略 `.history`；外部磁盘变更回调中触发 `onExternalDiskChange` 钩子自动拍 `pre_external` / `external` 快照
   - `packages/core/src/comments/service.ts`：在 `loadDoc`、`saveDoc`、`applyRevision`、`resolveSync` 接入可选 `HistoryService`；`loadDoc` 补充返回 `absPath` 与 `fileUrl`
   - `packages/core/src/tools.ts`：新增只读 `doc_history_list`、`doc_history_read` 两个 flat-schema 工具
3. **Host 路由层（`src/host/`）**
   - `history-routes.ts`：实现 6 条 `/history/*` 路由 + `/file/reveal` 路由
   - `routes.ts` & `index.ts`：挂载 `HistoryService` 与新路由，更新 `src/host/host.test.ts` 精确路由清单快照
4. **Editor 前端层（`packages/editor/src/`）**
   - `types.ts` & `api.ts`：补齐历史与文件操作接口（HTTP Adapter + Playground 内存 Mock 实现）
   - `extensions/merge-diff.ts`：扩展 `MergeDiffController` 支持 `mode: "external" | "history"`（历史模式下按钮文案切换为 `↩ 恢复此块` / `保留当前`，且支持暂存草稿不立即写盘）
   - `components/HistoryPanel.tsx`：右侧历史时间线抽屉（日期分组、语义标签、增删行数、里程碑创建/置顶/重命名）
   - `components/DocStudioView.tsx`：顶栏「历史」入口、右栏 `批注 | 历史` 切换、历史对比顶栏（整篇恢复 / 应用已选恢复 / 另存副本 / 退出）、`⋯` 菜单补齐文件操作组与轻提示 toast
   - `styles/history.css`（并在 `styles/index.css` 与 `styles/index.ts` 两处同时引入）：复用 DSH `--dsw-alias-*` 亮/暗双主题 token，克制简洁

---

## 6. 测试与验收标准

### 6.1 自动化单元测试与集成测试
- **`packages/core/test/history-store.test.ts`**：
  - 内容哈希去重、gzip 读写正确性、`.jsonl` 损坏行容错；
  - 5 分钟窗口 `manual` 节流合并；
  - 超出保留条数自动裁剪普通快照，且 `pinned` 里程碑永不被删；
  - `watchComments()` 对 `.ds-comments/.history/` 写入零误触发。
- **`packages/core/test/history-service.test.ts`**：
  - `loadDoc` → 外部连续 3 次覆写 → `pre_external` 与 `external` 均完整可查；
  - `restore()` 强制先拍 `pre_restore` 快照，再回滚成功，且可二次回滚回来；
  - `export` 导出副本不覆盖原文件、重名自动递增；
  - LaTeX 多文件项目级里程碑能同时记录并恢复全部子文件；
  - `doc_history_list` / `doc_history_read` 通过 flat-schema 静态断言。
- **`src/host/history-routes.test.ts`**：
  - 全 7 条新路由端到端 HTTP 测通；
  - `/file/reveal` 路径穿越拦截测试（`..`、工作区外路径均返回 400）。

### 6.2 真 Chrome 浏览器 E2E 与亮/暗双主题视觉验收
新增自动化浏览器验证脚本（覆盖真实 bundled Host + Chrome）：
1. **自动留档与历史抽屉**：打开文档 → 外部写盘两次 → 点开顶栏「历史」→ 列表正确显示 `外部变更` / `AI 改写前` 与 `+N / -M` 统计。
2. **逐块捞回与整篇回滚**：点击历史条目进入红绿对比 → 点某一块 `↩ 恢复此块` → 点击「应用已选恢复」→ 验证仅该段恢复、其余保留、且自动生成 `恢复前` 快照；再验证「整篇恢复」完整回滚。
3. **里程碑与另存副本**：创建命名里程碑并筛选 `★ 里程碑`；测试导出副本成功。
4. **`⋯` 菜单文件操作**：打开 `⋯` 菜单，验证「在 Finder 中显示」「复制完整路径」「复制相对路径」「复制文档链接」均可见且点击后触发正确行为与提示，亮/暗主题及 LaTeX 模式下布局无溢出、无遮挡（截图目视核对）。

---

## 7. 实施推进顺序

1. **Step 1**：实现 `packages/core/src/history/` 核心存储、Diff 统计与 `HistoryService`，并接入 `DocSyncEngine`、`CommentService` 与只读 MCP 工具 + 单元测试。
2. **Step 2**：实现 Host 7 条新路由（`/history/*` + `/file/reveal`）、`loadDoc` 返回 `absPath`/`fileUrl` + 路由安全集成测试。
3. **Step 3**：扩展 `MergeDiffController` 支持历史对比逐块捞回，新增 `HistoryPanel.tsx` 与 `history.css`，并在 `DocStudioView.tsx` 集成右栏切换、历史对比顶栏与 `⋯` 文件操作菜单。
4. **Step 4**：运行 `pnpm typecheck`、`pnpm build`、全量 `vitest`、以及真 Chrome E2E 交互 + 亮/暗主题视觉验收，并准备可直接在 DSH 打开体验的测试文档。
