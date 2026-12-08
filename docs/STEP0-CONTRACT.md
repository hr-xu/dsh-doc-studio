# Step 0 · DSH 上游真实契约锁定总表（Host + Client + 跨层接口）

> **核验基线**：官方仓库 `https://github.com/deepseek-ai/deepseek-harness` commit `841f76d3c51966375ebed9b25512ebce4ac02079`（`@deepseek-ai/dsh-root@0.2.3-alpha.3`，2026-11-28），全程于 `/tmp/dsh-upstream-*` 只读核验，**零触碰本机 `~/.dsh` 环境**。
> - Host 端完整源码级签名见：[STEP0-HOST-CONTRACT.md](./STEP0-HOST-CONTRACT.md)
> - Client 端完整源码级签名见：[STEP0-CLIENT-CONTRACT.md](./STEP0-CLIENT-CONTRACT.md)

---

## 1. 与 `docs/architecture.md` 初稿的关键修正（全局必守）

| 编号 | 模块 | 初稿假设 | 上游真实契约 | 本项目锁定实现 |
| :--- | :--- | :--- | :--- | :--- |
| **C1** | Host HTTP/SSE | `ctx.connection.fetch.register({ path: '/api/doc-studio' })` 前缀匹配 | **`fetchRoutes: Map<pathname, route>` 精确路径匹配**；仅支持 `GET / HEAD / POST`；handler 单参 `(req: Request) => Promise<Response>` | 每个端点独立注册精确路径（如 `/api/doc-studio/doc`、`/api/doc-studio/events`、`/api/doc-studio/inline-edit`） |
| **C2** | Host Tools | 仅声明 `parameters` JSON Schema | `ctx.tools.register(tool)` 中 **`output: { schema, render }` 为必填**；参数 Schema 严禁 `$ref` / `anyOf` | `packages/core/src/tools.ts` 构建期断言扁平 Schema，Host 包装补齐 `output` |
| **C3** | Host Skills | `rank: 550` | `@deepseek-ai/dsh-skill` 导出常量 **`BUNDLED_SKILL_RANK = 600`**，须在 `apply()` 内同步调用 `registerProvider` | 使用 `rank: 600`，`source: 'bundled'` |
| **C4** | Host LLM (`Cmd+K`) | 直接传 `purpose: 'inline-edit'` 且按 `local-*` 过滤 | `LlmRequestPurposeMap` 需 module augmentation；本地 CLI 走 ACP 子代理而非 `ctx.llm` provider，真实可用模型以 `ctx.llm.listProviders()` 为准 | 声明 `LlmRequestPurposeMap['inline-edit']`，以 `ctx.llm.listProviders()` + `agentDefaultModel` 选路，保留 `local-*` 防御性排除 |
| **C5** | 会话与工作区 | Host 侧 `ctx.sessions.list()` 读 `retainedBy.mainView` 与 `cwd` | `retainedBy` 仅在客户端；客户端通过 `sessionDirectory(ctx.sessions, sessionId)` 直接取 `workdir`，Host 侧 `cwd` 在 `ctx.sessionController.list()` | 客户端解析活跃会话 `workdir` 随请求透传，Host 做 `realpath` 边界校验 |
| **C6** | 右侧栏路由 | `openTab('doc-studio')` 打开文档，`id: 'doc-studio'` | `id`（实现身份 `dsh-doc-studio`）≠ `kind`（`doc-studio`）；`openTab(kind)` 仅开无资源页，打开文件须走 `openResource('dsh-resource://file/session/<sid>/<path>', { kind: 'doc-studio' })`；声明 `patterns` 会压过内置 `fallback` 预览 | 一期不声明 `patterns`（零侵入），注册文件右键菜单显式按 `{ kind: 'doc-studio' }` 打开 |
| **C7** | 左侧 Composer 注入 | 需 `conversation.input.left` 隐藏组件桥接 `inputActions` | `sidebar.right.pane.tab` 为 `scope: 'session'`，**组件直接从标准 Props 接收 `inputActions`**；`insertQuote(text, summaryObj)` 的 `summary` 为 `{ label, title, detail?, body }` | 直接调用 `props.inputActions.insertQuote(pointer.text, pointer.summary)` 并通过 `ctx.conversation.input.for(binding.ctx).focus()` 聚焦 |
| **C8** | 前端请求基准 | `fetch('api/doc-studio/...', { credentials: 'same-origin' })` | Desktop 端 `document.baseURI` 可能为 `dsh-app://app/` 自定义协议；上游统一用 `new URL(path, document.baseURI)` + `credentials: 'include'` | 统一封装在 `packages/editor/src/api.ts`（注意基准路径带尾斜杠 `api/doc-studio/`） |
| **C9** | Client 打包与样式 | 手工外置少量包、`Symbol.toStringTag` | 宿主隐式模块表共 **10 个基线 external**；其余 `@deepseek-ai/*` 严禁运行时 import；CSS 由 `meta().stylesheets` 交宿主 `<style data-plugin>` 托管；暗色选择器为 `body[data-ds-dark-theme]` | `scripts/build-client.mjs` 内置构建门禁自动拦截越界 require |
| **C10** | pnpm 锁文件 | 默认安装行为 | pnpm 11 默认 `autoInstallPeers: true` 会尝试从公共 npm 拉取不存在的 `@deepseek-ai/*` | `pnpm-workspace.yaml` 锁定 `autoInstallPeers: false` |

---

## 2. 跨模块 HTTP / SSE 协议总表（M1 → M3 统一约定）

所有路由均通过 `ctx.connection.fetch.register` 精确挂载于 `/api/doc-studio/*`：

### M1（已落地）
- `GET /api/doc-studio/files?workdir=<path>` → `{ ok: true, workdir, files: string[] }`
- `GET /api/doc-studio/doc?workdir=<path>&file=<rel>` → `{ ok: true, file, content, storageMode, threads, baselineHash }`
- `POST /api/doc-studio/doc/save` `{ workdir, file, content }` → `{ ok: true, baselineHash, updatedDocText? }`
- `GET /api/doc-studio/comments?workdir=<path>&file=<rel>&status=open|resolved|all&includeContext=true|false` → `{ ok: true, threads }`
- `POST /api/doc-studio/comments/add` → `{ ok: true, thread, threads, updatedDocText? }`
- `POST /api/doc-studio/comments/reply` → `{ ok: true, thread, threads, updatedDocText? }`
- `POST /api/doc-studio/comments/resolve` → `{ ok: true, thread, threads, updatedDocText? }`
- `POST /api/doc-studio/comments/storage-mode` → `{ ok: true, storageMode, threads, updatedDocText? }`
- `POST /api/doc-studio/comments/prune-resolved` → `{ ok: true, removed, threads, updatedDocText? }`

### M2（文件同步状态机与外部变更红绿 Diff）
- `POST /api/doc-studio/sync/watch` `{ workdir, file, editorDirty?, localText? }` → 注册/刷新文件同步状态并返回当前 `DocumentSyncSnapshot`（含 `approvedBaselineText`、`approvedBaselineHash`、`diskText`、`diskHash`、`hasExternalDiff`）
- `POST /api/doc-studio/sync/resolve` `{ workdir, file, content, action: "accept" | "reject" | "partial" }` → 将人类审阅决断后的全文写回磁盘（写入前登记 `recentSelfWriteHashes` 1500ms TTL 防自触发回声），当剩余 hunk 归零（`accept` / `reject`）时同步刷新 `approvedBaselineText` 与 `approvedBaselineHash`
- `GET /api/doc-studio/events?workdir=<path>&lastEventId=<seq>` → `text/event-stream` 短轮转 SSE（**连接满 6000ms 优雅关闭**，客户端携带 `lastEventId` 自动续连，规避阻塞宿主 10s 关闭排空锁），推送事件类型：
  - `doc-external-change`: `{ eventId, file, baselineText, baselineHash, diskText, diskHash, mergedText?, hasConflict? }`
  - `comments-updated`: `{ eventId, file, threads, storageMode }`
  - `heartbeat` / `rotate`: `{ eventId }`

### M3（轻量 `Cmd+K` 选区 Edit / Ask 流式接口）
- `POST /api/doc-studio/inline-edit`（`requestBody: 'buffered'`，响应 `text/event-stream` 流式输出，透传 `request.signal` 支持前端 `Esc` 立即中止上游 LLM 请求）：
  - 请求体：`{ mode: "edit" | "ask", fileKind: "md" | "tex", instruction: string, selection: string, prefixContext: string, suffixContext: string, provider?: string, model?: string }`
  - 响应 SSE 事件：`delta`（`{ text }`，Edit 模式下已由服务端流式剥离 `<replacement>` 外壳标签）、`done`（`{ fullText, backend: "dsh" | "byok" }`）、`error`（`{ code, message }`）
