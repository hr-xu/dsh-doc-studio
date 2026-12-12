# `dsh-doc-studio` 迭代路线与执行任务清单（TODO）

> 整理日期：2026-12-12 · 维护位置：`docs/AI-COLLAB-ITERATION-TODO.md`
> 适用范围：Markdown (`.md`) 与 LaTeX (`.tex`) 协作审阅全链路

---

## 0. 已完成基线（已合入 `main`，待统一发版）

- [x] **LaTeX PDF 审阅与双向 SyncTeX 工作台**（`255fa71`，详见 [`LATEX-PDF-REVIEW-PRD.md`](./LATEX-PDF-REVIEW-PRD.md)）
  - 多文件项目自动识别、零污染隔离编译（`latexmk` → `tectonic` → 已有 PDF）、报错保留 `last-good.pdf`
  - 纯 JS `.synctex.gz` 双向定位、PDF 划词批注 / 图表区域框选、`PDF 审阅 | 源码编辑 | 分栏`、暗底护眼滤镜
- [x] **内置轻量版本管理与 `⋯` 文件快捷操作**（`7869abd`，详见 [`VERSION-HISTORY-AND-FILE-ACTIONS-PRD.md`](./VERSION-HISTORY-AND-FILE-ACTIONS-PRD.md)）
  - `.ds-comments/.history/` 不可变 `.gz` 块 + 按文档拆分的只追加 `.jsonl` 索引、自动捕获 + 命名里程碑（含 LaTeX 项目级里程碑）
  - 右侧历史抽屉 + `unifiedMergeView` 红绿对比（支持整篇一键回滚、逐块 `↩ 恢复此块` 捞回、另存副本）+ 只读 MCP 工具（`doc_history_list` / `doc_history_read`）
  - `⋯` 菜单置顶文件操作组（在 Finder/资源管理器中显示、用默认应用打开、显示编译 PDF、复制完整路径/相对路径/文档链接）

---

## 1. Track 1（P0 · 最高频改稿痛点）：待改型划线标记（`AI 味重` / `需重写`）与一步落标弹出菜单

### 背景与设计决策
- 现有 3 种荧光笔标记（`keep` 保留 / `like` 佳作 / `note` 留意）全为正向/护栏信号，且被定义为“只做参考、不要处理”。
- 审阅 AI 草稿时最高频的直觉是「这里太 AI 了」或「这里写得不好要改」，希望**随手划线即标、零打字成本**，读完全篇后一键让 AI 批量修改。
- **保留原有 3 项 + 新增 2 项 = 共 5 项，按「待改 / 参考」分两组放进弹出菜单**：
  - 既 100% 向后兼容既有 `.ds-comments/*.json` 中的老标记，又保持划词胶囊清爽不膨胀。
  - 若后续觉得「留意」使用频率很低，可在 UI 折叠，数据结构零破坏。

### 任务拆解

- [x] **1.1 扩展 Core & Editor 数据模型与校验（向后兼容）**
  - 文件：`packages/core/src/comments/schema.ts`、`packages/editor/src/types.ts`、`src/host/routes.ts`
  - `MarkKind` 扩展为 5 种并分为两组：
    - **待改型（Actionable）**：
      - `ai_tone`（标签：`AI 味重`，样式：橙红波浪线，快捷键：`⌘⇧4`）—— 语义：腔调过重、套话/空话/过度工整，请重写得更自然、具体、像人话，优先对齐文中 `佳作` 风格。
      - `rewrite`（标签：`需重写`，样式：红色下划线，快捷键：`⌘⇧5`）—— 语义：表达拗口、写得不好或逻辑薄弱，需要重点重写（有理由按理由改，无理由由 AI 诊断改进）。
    - **参考型（Reference，保留原语义）**：
      - `keep`（标签：`保留`，绿，`⌘⇧1`）
      - `like`（标签：`佳作`，紫，`⌘⇧2`）
      - `note`（标签：`留意`，蓝，`⌘⇧3`）
  - 同步放开 `POST /api/doc-studio/marks/set` 与 `inlineMarkRef` 的 `kind` 校验列表。
  - 新增 `ACTIONABLE_MARK_KINDS = ["ai_tone", "rewrite"]` 与 `REFERENCE_MARK_KINDS = ["keep", "like", "note"]` 辅助常量。

- [x] **1.2 划词「标记」一步落标弹出菜单（零打字极速标记）**
  - 文件：`packages/editor/src/components/DocStudioView.tsx`、`packages/editor/src/extensions/marks.ts`、`packages/editor/src/styles/typography.css`、`packages/editor/src/styles/pdf-review.css`
  - 划词胶囊仍保持干净的 4 项（`批注 | 标记 | 改写 ⌘K | 提问`）；
  - 点击「标记」弹出紧凑的分组菜单（顶部「待改」：`AI 味重`、`需重写`；细分割线；下方「参考」：`保留`、`佳作`、`留意`）；
  - **新建标记时单击任意类型立即落标并关闭菜单**（不强制填理由、免去“选类型 → 点添加”两次点击）；
  - 点击正文/PDF 中**已存在的划线标记**时，打开轻卡片支持：补充/编辑一句话理由、切换类型、或移除标记；
  - 扩展 `marks.ts` 快捷键支持 `Mod-Shift-4`（`ai_tone`）与 `Mod-Shift-5`（`rewrite`）；
  - Markdown 编辑态、预览态（`ReadOnlyView`）与 LaTeX PDF 叠加层（`PdfReviewView`）同步补齐 `ds-mark-ai_tone`（橙红波浪下划线）和 `ds-mark-rewrite`（红色下划线/浅红底）样式（亮/暗双主题）。

- [x] **1.3 打通 AI 提示词与「0 批注也能一键发给 AI 修改」**
  - 文件：`packages/editor/src/pointer.ts`、`packages/editor/src/components/CommentRail.tsx`、`packages/editor/src/components/DocStudioView.tsx`、`packages/core/src/tools.ts`、`packages/core/src/inline-edit/`
  - 改造 `buildPointerPrompt()`：
    - 将 `ai_tone` / `rewrite` 单独列为 **【待修改划线标记】**，明确要求 AI 直接改写（或按 `suggest` 建议模式逐处给出替换），并明确指示「参考下文【佳作】的表达风格来改写【AI 味重】段落」；
    - 将 `keep` / `like` / `note` 继续列为 **【参考信号标记】**（护栏与正样本，不逐条回复）。
  - 改造右侧栏与工具栏触发条件：当 `openThreads === 0` 但存在至少 1 条待改型标记（`ai_tone` / `rewrite`）时，允许用户直接一键「将待改标记发给 AI 处理」。
  - `marks_list` MCP 工具输出同步附带 `actionable: boolean`（或清晰描述区分待改型 vs 参考型），便于 Agent 零歧义执行。

- [x] **1.4 待改标记改完自动清理机制**
  - 文件：`packages/core/src/comments/service.ts`、`packages/editor/src/components/DocStudioView.tsx`
  - 当人类在红绿 Diff 审阅中确认接受修改（`resolveSync` 完结、`applyRevision` 落盘、或人工直接修改覆盖了对应选区），检测所有 `ai_tone` / `rewrite` 标记：
    - 若原锚点文字已被实质重写（不再精确匹配，即原本进入 orphaned 状态），自动清理该待改标记（仅针对待改型 `ai_tone` / `rewrite`，`keep` / `like` / `note` 仍保留原有的待定位提醒逻辑）；
    - 同时在标记图例处提供「清空已完成/全部待改红线」轻量入口。

- [x] **1.5 Track 1 测试与真 Chrome 验收**
  - 单元测试：覆盖 5 种 `MarkKind` 持久化、`buildPointerPrompt` 拆分待改/参考两段、0 批注+待改标记生成指针、修改后自动清理已改写的 `ai_tone`/`rewrite` 而保留 `keep`/`like`/`note`。
  - 真 Chrome E2E：验证 Markdown 与 LaTeX PDF 划词一步标「AI 味重」、快捷键 `⌘⇧4/5`、一键发给 AI 指针内容正确、亮/暗双主题波浪线视觉验收。

---

## 2. Track 2（P1 · 短期协作防回退）：人类手改 Diff 感知与一键发送给 AI

### 背景与设计决策
- 人类直接动手改稿后，Agent 常因未重读全文或丢失“负样本”而不慎覆盖手改内容，也看不出人类刚刚定下的风格基调。
- 不每轮硬塞大段原始 diff（避免噪音与 token 浪费），采用 **「自动一行指针提醒 + 关键改动手动一键发 Diff」** 的轻重分离策略。

### 任务拆解

- [x] **2.1 计算「自上次 AI 介入以来的人类手改摘要」**
  - 文件：`packages/core/src/history/service.ts`、`src/host/history-routes.ts`、`packages/editor/src/types.ts`、`packages/editor/src/api.ts`
  - 新增轻量查询能力（可挂在 `history/list` 返回字段或独立轻字段 `humanEditsSinceLastAi`）：
    - 定位最近一条由 AI/外部引入的基准快照（`external` / `ai_edit` / `sync_resolved` / 若无则 `initial`）；
    - 若当前磁盘正文与其不同且存在人类手动修改，返回 `{ baseSnapshotId, addedLines, removedLines, changedLineRanges: string[] }`（如 `["L12-L15", "L48"]`）。

- [x] **2.2 「发给 AI」自动附带一行极简手改提醒**
  - 文件：`packages/editor/src/pointer.ts`、`packages/editor/src/components/DocStudioView.tsx`
  - 当点击「发给 AI」发送批注或待改标记时，若存在 `humanEditsSinceLastAi`：
    - 自动在指令末尾追加一行：
      `注：自上一版（snap_xxx）以来，我直接手改了 N 处（L12–L15、L48，+14/-9 行）。请尊重这些手改不要回退；如需了解我的修改意图与口吻，可调用 doc_history_read(snapshotId="snap_xxx", diffWithCurrent=true) 查看具体差异。`
    - 若人类未手改过，完全不追加任何文字（零噪音）。

- [x] **2.3 历史面板 & 对比条新增「把此差异发给 AI 参考」按钮**
  - 文件：`packages/editor/src/components/HistoryPanel.tsx`、`packages/editor/src/components/DocStudioView.tsx`
  - 在历史对比顶栏（`ds-history-bar`）及历史条目快捷操作中新增「发差异给 AI」按钮；
  - 点击后调用 `historySnapshot(..., { diffWithCurrent: true })` 获取精简 unified diff（超长时自动截断并提示 Agent 用 `doc_history_read` 看全量），通过 `onCompose` 包装为 `ComposerPointer` 插入左侧输入框，附带引导语（例如「以下是我刚手改的差异，请理解我的改写偏好并在后续写作中保持一致：」），方便用户顺手补充指令后发出。

- [x] **2.4 Track 2 测试与真 Chrome 验收**
  - 单元测试：验证 `humanEditsSinceLastAi` 精准识别 AI 之后的手动改写、无手改时返回 `null`、`buildPointerPrompt` 附带的一行提示格式正确。
  - 真 Chrome E2E：模拟 AI 写盘 → 人类手动编辑保存 → 点「发给 AI」验证提示含手改行号与快照 ID → 打开历史对比点击「发差异给 AI」验证 diff 正确写入 Composer。

---

## 3. Track 3（P2 · 长期复利沉淀）：`(AI 原稿 → 人类手改)` 偏好语料提取与写作规范蒸馏

### 背景与设计决策
- `.ds-comments/.history/` 天然记录了每次写作迭代的完整快照链。
- 与其每轮硬灌原始 diff，更有价值的是把一段时间积累下来的 `(AI 产出 → 人类手改)` 以及外部 Diff 中人类拒绝（`reject`）的片段提取出来，定期离线蒸馏成几百字的高密度「个人写作准则 / 避坑清单」。

### 任务拆解

- [x] **3.1 过滤提取高价值「AI → 人类」改写对子**
  - 文件：`packages/core/src/history/edit-pairs.ts`（新建）、`packages/core/src/history/service.ts`
  - 扫描工作区内单文件或全部文档的 `.history` 快照链，自动识别相邻的 `(external | ai_edit) → (manual | sync_resolved)` 改写对；
  - 噪音过滤：跳过仅空白/换行变化或单字符拼写微调的块，只保留有实质语义改写价值的 hunk（附带前后 1–2 行上下文、文件类型 `md`/`tex`、以及该段落上是否同时带有 `ai_tone` / `like` 标记）。
  - 同步在 `resolveSync` 审阅记录中可选记录人类明确「放弃（Reject）」的块摘要（强负样本信号）。

- [x] **3.2 新增只读 MCP 工具 `doc_history_edit_pairs` 与离线风格提炼入口**
  - 文件：`packages/core/src/tools.ts`、`src/host/history-routes.ts`、`packages/editor/src/components/HistoryPanel.tsx`
  - 在 `tools.ts` 新增只读 flat-schema 工具 `doc_history_edit_pairs({ workdir?, file?, limit?, sinceDays? })`，供 Agent 批量读取近期高质量 `(before_ai, after_human)` 改写样本；
  - 在历史面板底部提供轻量入口「总结我的改稿偏好」（点击向左侧 Composer 插入一条结构化复盘指令，引导 Agent 调 `doc_history_edit_pairs` 归纳出按文体分档的写作规范草稿，供用户审阅确认后沉淀到工作区 `STYLE.md` 或个人写作 Skill）。

- [x] **3.3 Track 3 测试**
  - 单元测试：验证多轮混合快照中准确抽取出 `AI -> Human` 成对 hunk、正确过滤纯空格/标点噪音、flat-schema 校验通过。

---

## 4. Track 4（发布与真机收尾）：真实 DSH 桌面端实测与 `v0.4.0` 发布

- [x] **4.1 全量自动化回归与真 Chrome 视觉验收**
  - 运行 `pnpm typecheck`、`pnpm build`、全量 `vitest`、`verify-browser.py`、`verify-latex-browser.py`、`verify-history-browser.py` 及新增的标记/手改 diff E2E；
  - 亮/暗双主题截图目视核对（零样式溢出、零叠层遮挡、零对比度缺陷）。
- [ ] **4.2 本机真实 DSH 桌面端实测**
  - 刷新本机 DSH 插件后，在真实 DSH 宿主壳中实测 `client.js` 挂载、Markdown + LaTeX PDF 审阅、5 类划线标记、版本历史回滚、以及「在 Finder 中显示」实际唤起系统窗口。
- [ ] **4.3 更新文档并发布 `v0.4.0`**
  - 更新 `README.md` 与版本说明（涵盖 LaTeX PDF 审阅、内置版本历史、`⋯` 文件快捷操作、待改型划线标记、人类手改 Diff 协作）；
  - 校验公开仓库零个人路径与私密内容泄漏；
  - bump 版本号至 `0.4.0`，打包并推送 tag + GitHub Release。

---

## 推荐执行节奏

1. **第一阶段（立即可做，体感提升最大）**：完成 **Track 1（待改型划线标记 + 一步弹出菜单 + 0 批注发 AI + 改完自清）**
2. **第二阶段（紧接着补齐协作闭环）**：完成 **Track 2（人类手改一行指针 + 一键发 Diff 给 AI）**
3. **第三阶段（收口发版 `v0.4.0`）**：完成 **Track 4（真 DSH 联调 + 文档更新 + 发 `v0.4.0`）**，或按需要把 **Track 3（长期偏好蒸馏）** 一并做完再发。
