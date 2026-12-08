# Step 0 · DSH Host 与插件打包契约核验（doc-core）

> 核验基线：上游 `https://github.com/deepseek-ai/deepseek-harness` 浅克隆至 `/tmp/dsh-upstream-host-ref`，
> commit `841f76d3c51966375ebed9b25512ebce4ac02079`（`dsh 0.2.3-alpha.3`，2026-11-28）。所有路径均相对该仓库根目录。
> 方式：只读阅读源码与 `.d.ts` 契约（未触碰本机 `~/.dsh`）。与 `docs/architecture.md` 假设有出入的地方用 ⚠️ 标出。

## 0. 结论速览（与 architecture.md 的出入）

| # | architecture.md 假设 | 上游真实行为 | 影响 / 处置 |
| :-- | :-- | :-- | :-- |
| 1 | `ctx.connection.fetch.register({ path: '/api/doc-studio', ... })` 作为**前缀**路由 | **精确路径匹配**（`fetchRoutes: Map<pathname, route>`），方法仅 `GET / HEAD / POST`，`fetch(request) => Promise<Response>` 单参 handler | 每个端点单独注册精确路径（`/api/doc-studio/comments` 等），或改用 `ctx.webServer.register({ kind: 'prefix', ... })`；不能用 PUT/DELETE/PATCH |
| 2 | `ctx.tools` 注册工具"扁平 JSON Schema" | `ctx.tools.register(tool: ToolDefinition)`；**`output: { schema, render }` 为必填**，`execute(args, exec)` 返回 canonical JSON 值；参数 Schema 受 DSH 强制子集约束（`$ref`/`anyOf` 直接拒绝；`oneOf` 上游支持但本项目禁用） | `src/host/tools.ts` 需同时声明 `parameters` 与 `output.schema` + `output.render` |
| 3 | `ctx.skills.registerProvider(...)`，`rank: 550` | `registerProvider(create: (control) => SkillProvider): () => void`，同步在 `apply` 内注册；`source: 'bundled'`，`BUNDLED_SKILL_RANK = 600`（由 `@deepseek-ai/dsh-skill` 导出） | 用导出常量 `BUNDLED_SKILL_RANK`，不要写死 550 |
| 4 | `purpose: 'inline-edit'` 直接传给 `ctx.llm.stream` | `purpose` 类型来自 `LlmRequestPurposeMap`（可合并接口），**未声明则类型报错** | 需 `declare module '@deepseek-ai/dsh-llm' { interface LlmRequestPurposeMap { 'inline-edit': 'inline-edit' } }` |
| 5 | 过滤 `local-*` / `local-acp-*` provider 路由 | **上游 DSH 不存在此命名约定**（全仓库无该前缀常量；本地 CLI Agent 走 `packages/acp` 子代理通道，不是 `ctx.llm` provider 路由） | 改为按 `ctx.llm.listProviders()` 是否存在已注册 adapter 过滤；`local-*` 过滤可保留为无害兜底 |
| 6 | `ctx.sessions.list()` 定位 `(s.retainedBy?.mainView ?? 0) > 0` 的活跃会话 | `ctx.sessions.list(): Session[]` 只返回**进程内活 Session**，**没有 `retainedBy`、没有 `cwd`**；`retainedBy.mainView` 只存在于**客户端** `sessionController` 的 sessions store 行中 | Host 侧用 `ctx.sessionController.list()` → `SessionSummary[] { sessionId, cwd?, running, blank, ... }`；"当前活跃会话"应由客户端请求携带 `sessionId`，Host 再查 `cwd` |
| 7 | `plugin.js` 顶层导出 `name`/`inject`/`apply` | 正确；但包为 `"type": "module"`，**`plugin.js` 必须是 ESM 具名导出**（不能 `module.exports`）；Loader `unwrapExports` 兼容 `default` 导出 | 已按 ESM 具名导出落地占位 |
| 8 | `"dsh": { "client": { "platform": "web" }, "bundle": { "patch": "./cordis.patch.yml" } }` | 与 `DshManifest` 一致，另有 `manifestVersion?: 1`；`client` 还有 `inject?` / `immediately?` / `external?: string[]` | 已落地；`external` 清单待 `STEP0-CLIENT-CONTRACT.md` 定稿 |
| 9 | `@deepseek-ai/*` 放 `peerDependencies: "*"` | 上游兼容性检查对 `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*` peer 做 `semver.satisfies(runtime, range)`，`*` 恒通过；profile 以 `nodeLinker: hoisted` + `autoInstallPeers: false` 安装，peer 由运行时解析 | 红线可行；已落地 12 个 peer（见 §1.4） |

## 1. 插件清单与入口规范

### 1.1 `package.json` 的 `dsh` 字段 — `packages/util/package-manifest/src/types.ts`

```ts
/** DSH-specific author declarations. */
export interface DshManifest {
  /** Manifest format version, independent of the npm package and Session format versions. */
  manifestVersion?: 1
  /** Bundle metadata consumed by the profile launcher. */
  bundle?: DshBundleManifest
  /** Profile metadata consumed by the profile launcher. */
  profile?: DshProfileManifest
  /** Client module loading and build metadata. */
  client?: DshClientManifest
}
export interface DshBundleManifest {
  /** Supported Node Host platform names; omission allows every operating system. */
  platforms?: string[]
  /** One patch file path, or an ordered list applied in sequence, each relative to the declaring package root. */
  patch: string | string[]
  /** Show the bundle in GUI lists before the profile enables or installs it; omission means true. */
  listedByDefault?: boolean
}
export interface DshClientManifest {
  /** Client platform identifier; the Web consumer selects `web`. */
  platform: string
  /** Informational package-name dependencies, not Cordis service injection. */
  inject?: string[]
  /** Boot phase-one registration barrier; absent means the shared application batch. */
  immediately?: boolean
  /** Exact module-table requests beyond the implicit client baseline, including subpaths such as `<pkg>/client`; absent means baseline externals only. */
  external?: string[]
}
```

- Bundle 发现与挂载：`packages/boot/app-boot/src/profile.ts` 头注释 —— profile 目录（`$DSH_HOME/profiles/<name>`）的 `package.json.dsh.profile.bundles` 列出 bundle 包名；每个 bundle 的 `dsh.bundle.patch` 指向的 patch 文件按序应用，再应用 profile 自己的 `cordis.patch.yml`，最后是 launcher 层（`--patch`）。
- `dsh.bundle.patch` 既可是字符串也可是数组（`bundlePatchPaths()`，`profile.ts:70`）；文件不存在时 `loadOverlayPatches` 直接 throw（`packages/boot/app-boot/src/index.ts:555`）。
- 版本兼容：`packages/boot/app-boot/src/plugin-compatibility.ts` —— 有 `engines.dsh` 则只看它；否则逐个检查 `peerDependencies` 中 `@deepseek-ai/dsh` 与 `@deepseek-ai/dsh-*`，`semver.satisfies(runtimeVersion, range, { includePrerelease: true })`；`*` 恒满足。不满足则拒绝安装，需 `dsh plugin allow-version` 豁免。

### 1.2 `cordis.patch.yml` 格式 — `vendor/include/src/patch.ts`、`packages/boot/app-boot/src/index.ts`

顶层是 YAML 数组，每项是 `@deepseek-ai/cordis-plugin-include` 的 `PatchOptions`：

```ts
export interface PatchOptions {
  id?: string            // 定位已有 entry（覆盖 config / disabled / inject）
  insert?: EntryOptions[]  // 新增 loader entry
  name?: string
  config?: any
  disabled?: boolean | null
  inject?: any
}
```

`insert` 中的 `name` 是模块说明符：裸包名从 profile `node_modules` / 安装目录解析；以 `./`、`../` 或绝对路径开头的相对路径会相对 patch 文件转为 `file://` URL（`anchorInsertedPluginNames`）。本仓库落地：

```yaml
- insert:
    - id: doc-studio
      name: 'dsh-doc-studio'
```

### 1.3 `plugin.js` 加载机制 — `vendor/loader/src/config/entry.ts:266-274`、`vendor/loader/src/index.ts:229`

```ts
moduleNamespace = await this.parent.tree.import(this.options.name, this.getOuterStack)
const plugin = this.loader.unwrapExports(moduleNamespace)   // exports.default ?? exports；再按 __esModule 解包
this.fiber = this.ctx.registry.plugin(plugin, this.options.config, this.getOuterStack)
```

Cordis 插件形状（`vendor/cordis/src/registry.ts`）：

```ts
export interface Base<T = any> {
  name?: string                 // 仅用于诊断/日志
  Config?: StandardSchemaV1<any, T>   // 启动前校验 config（schemastery / zod 均实现 Standard Schema）
  inject?: Inject               // string[] 或 { [service]: config }；缺任一服务则不加载
  provide?: string | string[]
  intercept?: Dict<boolean>
}
export interface Object<T = any> extends Base<T> { apply(ctx: Context, config: T): any }
```

- `inject` 可在 patch entry 用 `inject:` 覆盖（`Inject.resolve(fiber.entry.options.inject, fiber.inject)`）。
- 顶层懒加载：`apply` 内 `await import('./src/host/index.js')` 可行（`apply` 允许 async）。
- 服务注入名即 `ctx.<name>`：`connection`、`tools`、`skills`、`llm`、`sessionController`、`agentDefaultModel`、`webServer`、`sessions`。

### 1.4 本仓库清单（已落地）

- `exports`: `"." → ./plugin.js`、`"./client" → ./client.js`、`"./package.json"`。
- `peerDependencies`（全部 `"*"`，仅取类型）：`@deepseek-ai/cordis`、`dsh-agent`、`dsh-agent-default-model`、`dsh-api-session-controller`、`dsh-brand`、`dsh-client-connection`、`dsh-client-modules`、`dsh-host-webserver`、`dsh-llm`、`dsh-session`、`dsh-skill`、`dsh-tools`（后十一者带 `@deepseek-ai/` 前缀）。

## 2. HTTP / SSE 注册接口

### 2.1 `ctx.connection.fetch.register` — `packages/client/connection/src/rpc.ts:139-167`

```ts
export type ConnectionFetchMethod = 'GET' | 'HEAD' | 'POST'
export type ConnectionRequestBodyMode = 'buffered' | 'streaming'

export interface ConnectionFetchRoute {
  /** Absolute path below `/api`; query parameters remain available on the request URL. */
  readonly path: string
  /** Methods this route owns. Other methods continue through normal shared-channel dispatch. */
  readonly methods: readonly ConnectionFetchMethod[]
  /** Buffered requests obey the configured JSON cap; streaming requests arrive with backpressure and no aggregate cap. */
  readonly requestBody: ConnectionRequestBodyMode
  readonly fetch: (request: Request) => Promise<Response>
}
export interface HostConnectionFetch {
  /** @returns disposer that unregisters the route (async). */
  register(route: ConnectionFetchRoute): () => Promise<void>
}
```

行为要点（`rpc-host.ts`）：

- **精确路径**：`this.fetchRoutes.get(new URL(request.url).pathname)`，Map 精确命中；query 保留在 `request.url` 上。
- 校验 `assertFetchRoute`：path 必须是 `/api/<segment>(/<segment>)*`，segment 匹配 `^[A-Za-z0-9_$.-]+$`；`methods` 非空且不重复。
- 重复注册同一路径 throw `exact Fetch route ... is already registered`。
- **仅 owner Peer 可达**：`peer.principal.kind !== 'owner'` → 403（绕过 Gateway 访问控制，所以只允许 owner）。
- 请求体：`buffered` 受 JSON 字节上限约束（超限 413），`streaming` 带背压无总量上限。
- handler 只收一个 `Request`（标准 Fetch），无 `peer` 参数；`request.signal` 在客户端断开时 abort（`http-bridge.ts:44-51`，监听 `res.on('close')`）。

### 2.2 Streaming / SSE 返回 — `packages/client/connection/src/http-bridge.ts:96-133`

```ts
const response = await apiHandler.fetch(request, peer)
res.writeHead(response.status, responseHeaders)
if (response.body === null) { res.end(); return }
for await (const chunk of response.body) {          // 背压：res.write() 为 false 时等 drain / close
  if (abort.signal.aborted) continue
  if (!res.write(chunk) && !res.destroyed) { await drainOrClose() }
}
res.end()
```

→ SSE 直接返回 `new Response(readable, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } })`，用 `request.signal` 感知断开；桥接层逐 chunk 写入且支持背压，没有额外封装。

### 2.3 前缀路由替代方案 — `packages/host/webserver/src/index.ts:114-129, 520`

```ts
export type WebRouteKind = 'exact' | 'prefix'     // prefix 匹配 p 与 p/<anything>
export type WebAuthPolicy = 'anonymous' | 'required' | 'deny'
export interface WebRoute {
  kind: WebRouteKind
  path: string   // 绝对路径，无尾斜杠
  handler: (req: IncomingMessage, res: ServerResponse, peer?: PeerScope) => void | Promise<void>  // 可长期持有响应（SSE）
  auth?: WebAuthenticationRule   // 默认 'required'
}
// ctx.webServer.register(route: WebRoute | WebResourceRoute): () => void
```

若坚持架构里的 `/api/doc-studio/*` 前缀风格，可注册 `{ kind: 'prefix', path: '/api/doc-studio', auth: 'required', handler }` 自行分发；这是 node:http 风格，SSE 需自行 `flushHeaders()`。**建议**：JSON 端点走 `connection.fetch.register`（Fetch 风格，天然同源鉴权），SSE 走 `webServer.register` 或同样用 Fetch 风格流式 `Response`，M1 时二选一实测。

## 3. 工具与技能注册接口

### 3.1 `ctx.tools.register` — `packages/core/tools/src/index.ts:166`

```ts
register(tool: ToolDefinition): () => void   // 同步返回 disposer；重复名 / 保留名 run_code 抛错
```

`ToolDefinition`（`packages/core/tools/src/contracts.ts:56`）：

```ts
export interface ToolDefinition extends ToolSchema {   // ToolSchema: name, description, parameters: Record<string, unknown>, deferLoading?: true
  /** Mandatory canonical output declaration. */
  readonly output: ToolOutputDefinition
  execute(args: unknown, exec: ToolRunContext): Promise<unknown>   // 返回 output.schema 声明的 canonical JSON 值
  timeoutMs?: number
  readonly guidance?: ToolGuidance          // 新工具不建议使用
  isConcurrencySafe?(args: unknown): boolean
}
export interface ToolOutputDefinition {
  readonly schema: JsonSchemaNode
  render(args: unknown, value: JsonValue): ContentBlock[]      // 例：[{ type: 'text', text: JSON.stringify(value) }]
  presentationMeta?(args: unknown, value: JsonValue): JsonValue
}
```

`ToolRunContext`（`contracts.ts:259`）：`callId`, `name`, `arguments`, `agent?`, `signal: AbortSignal`, `token`, `definition?`, `deferContext(msg)`, `concludeTurn()`。`execute` 必须响应 `exec.signal`。

**Schema 强制子集**（`packages/core/tools/src/json-schema.ts:31-60`，`assertSupportedJsonSchema` 会拒绝其他关键字）：

```ts
export interface JsonSchemaNode {
  type?: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null'
  oneOf?: JsonSchemaNode[]      // 上游支持；本项目红线禁用
  properties?: Record<string, JsonSchemaNode>
  required?: string[]           // 每个必须出现在 properties 中
  additionalProperties?: boolean
  items?: JsonSchemaNode
  enum?: (string | number | boolean | null)[]
  const?: string | number | boolean | null
  description?: string; title?: string; default?: JsonValue; examples?: JsonValue
}
```

→ 没有 `$ref` / `anyOf` / `minimum` / `maxLength` 等；枚举用 `enum: [...]`（`status?: "open" | "resolved" | "all"` 可扁平表达）。推荐用 `defineTool()`（`schema.ts:557`，`@deepseek-ai/dsh-tools` 导出）获得参数推断与严格校验。

作用域：`register` 注册到调用方 Context 的 layer；工具经由所选 root（Native / PTC）暴露给模型，插件在全局 ctx 注册即对所有 Agent 可见。

### 3.2 `ctx.skills.registerProvider` — `packages/skill/skill/src/index.ts:393`

```ts
export const BUNDLED_SKILL_RANK = 600
export type SkillSource = 'project-dsh' | 'project-agents' | 'runtime' | 'user-dsh' | 'user-agents' | 'custom' | 'bundled' | (string & {})
export interface SkillInvocationPolicy { readonly modelInvocable: boolean; readonly userInvocable: boolean }
export interface SkillCandidate extends SkillSummary {   // SkillSummary: name, description, whenToUse?, invocation, source, provider, resourceBase?, path?
  readonly rank: number        // 低者胜出（同名冲突）
  readonly locator: unknown
  readonly metadata?: Readonly<Record<string, unknown>>
}
export interface SkillProvider {
  readonly name: string        // 不能是保留的 'runtime'
  readonly list: (options: { cwd?, signal? }) => Promise<readonly SkillCandidate[] | { candidates, complete }>
  readonly get: (candidate: SkillCandidate, options: { cwd?, signal? }) => Promise<SkillDefinition | undefined>
}
registerProvider(create: (control: { signal: AbortSignal; invalidate(): void }) => SkillProvider): () => void
```

- 必须在 `apply()` 内**同步**注册；远端初始化放在 `list()` 内。`name` 重复或 `'runtime'` 抛错。
- 官方 bundled 范例：`packages/skill/skill-office/src/index.ts:110-133` —— `source: 'bundled', rank: BUNDLED_SKILL_RANK, resourceBase: { kind: 'directory', path }, locator: join(dir, 'SKILL.md')`，`provider: 'dsh-office'`。
- `resourceBase: { kind: 'directory', path }` 让 SKILL.md 正文能解析相对资源引用。

**SKILL.md frontmatter**（`packages/skill/skill-filesystem/src/index.ts:822-851, 1019-1057`）：YAML `---` 块；`name`（kebab-case，`isSkillName`）与 `description` 必填；可选 `metadata`（object）、`disable-model-invocation`（bool）、`user-invocable`（bool）。

## 4. 模型流式调用接口

### 4.1 `ctx.llm.stream` — `packages/llm/llm/src/index.ts:1165`、`types.ts:564`

```ts
stream(options: GenerateOptions): AsyncIterable<StreamChunk>   // 经 'llm/stream' waterfall，可被中间件包裹

export interface GenerateOptions<Purpose extends string = LlmRequestPurpose> {
  provider: string              // 已注册的 provider route（选中 adapter）
  model: string
  reasoningEffort?: ReasoningEffortId
  messages: RequestMessage[]    // 'Ordered conversation messages, exactly as the provider sees them'；单轮可直接传 [{ role:'user', content }]
  system?: string               // 单轮调用者的 system prompt（adapter 放到 provider 的 system 槽）
  tools?: ToolSchema[]
  toolHistory?: ToolHistory
  temperature?: number; maxTokens?: number; stop?: string[]
  signal?: AbortSignal
  sessionId?: Branded<'SessionId'>
  purpose?: Purpose             // Purpose = Extract<keyof LlmRequestPurposeMap, string>，需 module augmentation 声明
}
export type StreamChunk =
  | { type: 'block-start'; index: number; blockType: ContentBlockType }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id: ToolCallId; name?: string; argumentsDelta: string }
  | { type: 'block-end'; index: number; block: ContentBlock }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'finish'; reason: FinishReason; replayState?: ReplayEnvelope }
export type FinishReason = { kind: 'stop' } | { kind: 'tool-calls' } | { kind: 'max-tokens' }
  | { kind: 'aborted'; failure: LlmFailure } | { kind: 'error'; failure: LlmFailure }
```

- 内联改写只需累积 `text-delta`，以 `finish.reason.kind` 收尾。
- **重试**：`packages/llm/llm-retry` 只监听 `agent/request-error`（`index.ts:241`），**直接 `ctx.llm.stream` 不会自动重试** → `llm-bridge.ts` 需自包轻量重试，可读 `ctx.llm.providerRetryPolicy(provider)` 获取策略（`index.ts:650`）。

### 4.2 默认模型与可用路由

- `ctx.agentDefaultModel.currentSelection(): ModelSelection`（`packages/core/agent-default-model/src/index.ts:68`）→ `{ provider, model, reasoningEffort? }`；另有 `saveSelection()`。
- `ctx.llm.listProviders(): LlmProviderInfo[]`（`index.ts:465`）→ `[{ id, name }]`，只列**已注册 adapter** 的 route；`listModels(provider)` 查模型列表。
- ⚠️ 上游没有 `local-*` / `local-acp-*` provider 命名；可用性判断以 `listProviders()` 为准。

## 5. 会话感知与投递接口

### 5.1 `ctx.sessions`（`packages/core/session/src/index.ts:849`）

`list(): Session[]` 仅进程内活会话（创建序），`get(id)`；Session 对象有 `id`、事件流、`requestContext()` 等，**无 `cwd`、无 `retainedBy`**。

### 5.2 `ctx.sessionController`（`packages/api/session-controller/src/index.ts`）

```ts
list(_request: SessionListRequest, signal: AbortSignal): Promise<{ items: readonly SessionSummary[] }>
// SessionSummary: agentAvailable, sessionId, updatedAt, running, blank, parentSessionId?, origin?, cwd?: string, projections?

async prompt(request: SessionPromptRequest, signal: AbortSignal): Promise<SessionPromptValue>
export interface SessionPromptRequest {
  readonly requestId: SessionRequestId      // 客户端生成，Branded string
  readonly sessionId: SessionId              // Branded string
  readonly mode: 'queue' | 'steer'
  readonly content: readonly PromptContentPart[]   // { type:'text', text } | { type:'image', mediaType, data, name? } | { type:'file', receiptId }
  readonly clientTimeZone?: string            // 须为合法 IANA 区域名，否则 session/invalid-time-zone
}
export interface SessionPromptValue { readonly accepted: true }
```

注意：`content` 为空数组表示"继续失败会话"；非空必须含非空白文本或附件；Branded id 用 `brandString()`（`@deepseek-ai/dsh-brand`）构造；Session 不存在抛 `ApiSessionNotFound`；非 owner 调用会把 principal 记进 `MessageSource`。

### 5.3 ⚠️ 活跃会话识别

`retainedBy.mainView` 只在**客户端**（`packages/client/ui-session/src/client/index.ts:447`、`ui-workspace/src/client/navigation.ts:560`，来源是 `sessionController` 的 client sessions store `SessionRetainInfo`）。右侧栏 Tab 在客户端可读；Host 侧应让客户端请求携带 `sessionId`，再用 `sessionController.list()` 取 `cwd`。

## 6. 客户端构建契约概览（供与 `STEP0-CLIENT-CONTRACT.md` 交叉核对）

- 客户端行来自 **live Loader entries** 中声明 `dsh.client` 的包（`docs/subsystems/client-modules.md:101`）：`platform: 'web'`，打包产物由 `exports["./client"]` 提供 → **bundle 必须同时有 `cordis.patch.yml` insert 条目**，Host/Client 两半才都会被加载。
- 注册入口：`window.__ModuleLoader__.load(registration)`（`packages/client/modules/src/client/manifest.ts:446-470`），`registration = { id, factory: (require) => exports, deps?, meta? }`。
- **`id` 必须等于包名**：`stripClientSuffix` 把 `<pkg>/client` 归一到 `<pkg>`；加载后未以该 id 注册则报 `loaded without registering "<id>" via __ModuleLoader__.load`（`system.ts:322`）。
- `require(specifier)`：同步解析已到达的共享模块或本包 chunk；`require.async(spec, { deps })` 异步取模块或本包 chunk；`require.asset(ref)` 取包资源。
- externals：`dsh.client.external?: string[]` 列出"implicit client baseline 之外"的精确模块请求；默认基线包含哪些（react 等）由 doc-editor 在客户端契约中确认。
- 本仓库 `client.js` 由 `scripts/build-client.mjs`（doc-editor 负责）生成，`.gitignore` 已忽略。

## 7. 环境事实（本机）

- 仓库机器 PATH 中**没有系统 Node / pnpm**；仅 DSH 运行时自带 Node `v24.21.0` + pnpm `11.28.5`。
- ⚠️ DSH 自带 Node 为 hardened-runtime 签名二进制，macOS 拒绝 `dlopen` 第三方原生模块（`rolldown-binding.darwin-arm64.node`：`code signature ... different Team IDs`）→ **vite 8 / vitest 5 无法在 DSH 自带 Node 下运行**。Step 0 验证使用下载至 `/tmp/dsh-node-portable` 的官方 Node `v24.21.0`（SHA256 已校验），pnpm 仍用 11.28.5。长期方案需主理人决策（安装系统 Node，或固定无原生依赖的工具链）。
- pnpm 11：构建脚本默认拒绝，需在 `pnpm-workspace.yaml` 声明 `allowBuilds: { esbuild: true }`（`package.json` 的 `pnpm` 字段已不再读取）。
