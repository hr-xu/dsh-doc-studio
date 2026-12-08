# Step 0B · DSH 上游 Web Client 契约核验（Client 侧）

> 核验基线：上游 `https://github.com/deepseek-ai/deepseek-harness` 浅克隆于 `/tmp/dsh-upstream-client-ref`，commit `841f76d`（2026-11-28），根 `package.json` 版本 `@deepseek-ai/dsh-root@0.2.3-alpha.3`。
> 所有路径均为上游仓库相对路径；类型均为源码逐字摘录（删减处以 `…` 标出）。
> 范围：§1 模块加载协议、§2 右侧栏、§3 Composer、§4 活跃会话/工作目录、§5 主题与 CM6 挂载。Host 侧契约见 `docs/STEP0-HOST-CONTRACT.md`。
> 执行人：doc-editor。本文档为 Step 0 唯一写入文件。

---

## 0. 与 architecture.md 的差异速览（先读这一节）

| # | architecture.md 假设（§4.1.2 / §4.1.3） | 上游实际 | 影响与决策 |
| :-- | :-- | :-- | :-- |
| D1 | Client 导出对象须带 `Symbol.toStringTag: 'Module'` | 上游 loader 与模块系统均**不检查** `toStringTag`；仅做 `exports.default ?? exports` 与 `__esModule` 二次解包（`vendor/loader/src/index.ts:229-237`）。 | 非必需；保留无害（esbuild `__esModule` 标记会被二次解包，**推荐工厂直接返回具名导出对象**，勿再套 `default`）。 |
| D2 | `ctx.sidebarRight.openTab('doc-studio')` 打开文档 | `openTab(kind)` 只开**页面型** Tab（无 `patterns`，无资源地址）；打开文件必须 `openResource('dsh-resource://file/…', { kind })`。两者都作用于"屏幕上会话"（`mounted`），无会话时 **throw**。 | M1 两条路都要接：`openTab('doc-studio')` 开工作台首页；`openResource(fileAddress, { kind: 'doc-studio' })` 定位文档。 |
| D3 | 注册 `id: 'doc-studio'` | `id` 是**实现身份**（建议包名 `dsh-doc-studio`），`kind` 才是 `openTab` 的参数；两者是不同字段，`id` 同时是 `sidebar.right.pane.tab` 的 `key`。 | 定义 `{ id: 'dsh-doc-studio', kind: 'doc-studio', … }`。 |
| D4 | 若 Tab 组件拿不到 `inputActions`，用 `conversation.input.left` 隐藏桥接兜底 | **不需要桥接**。两条直达路径均已核实：(a) `inputActions` 是 `SessionStandardProps`，所有 `scope: 'session'` 插槽组件（含 `sidebar.right.pane.tab`）**直接收到 prop**；(b) 任意 ctx 可 `ctx.conversation.input.for(ctx.sessions.binding(sessionId).ctx)` 取 `SessionInput`（含 `insertQuote/setDraft/focus`）。 | 一期直接走 (a)/(b)。桥接模板见 §3.4，仅作备用。 |
| D5 | `inputActions.insertQuote(fullPrompt, compactSummary)` | 签名是 `insertQuote(text: string, summary?: QuoteSummary): boolean`；`summary` 是**对象**（`{ label, title, detail?, body }`）而非字符串。**没有** `insertText(text)` 单参形态，实际是 `insertText(text, span: TokenSpan): boolean`，`span` 必须先 `captureInsertion()` 取得。 | 指针指令推荐 `setDraft`/`insertQuote`；`insertText` 需先 `captureInsertion`。 |
| D6 | `ctx.sessions.list` 定位 `(retainedBy.mainView ?? 0) > 0` | 客户端 `ctx.sessions` 是 `ISessions`：`list` 是 `ObservableSnapshot<SessionListState>`（需 `.getSnapshot()`），`retainedBy` 在 `ctx.sessions.retainInfo(id).getSnapshot()` 而非 list 行上。上游自己用 `ctx.uiSession.adapter.current.getSnapshot().key` 取主会话。 | 用 `ctx.sidebarRight.mounted` 或 `ctx.uiSession.adapter.current`。 |
| D7 | 前端 `fetch('api/doc-studio/...', { credentials: 'same-origin' })` | 上游约定以 `document.baseURI` 为基准：`new URL(path, document.baseURI)`（Desktop 下页面可能是 `dsh-app://app/` 自定义 scheme）；上游 fetch 用 `credentials: 'include'`。 | 改为 `fetch(new URL('api/doc-studio/…', document.baseURI), { credentials: 'include' })`。 |
| D8 | 外部化 `react`、`react-dom`、`@deepseek-ai/dsh-client-ui-primitives` | 隐式基线共 10 个（见 §1.3），含 `react/jsx-runtime`、`react-dom/client`、`@deepseek-ai/cordis`、`zod`、`@tanstack/react-virtual`、`dsh-client-store`、`ui-slots`、`ui-dockkit`。**其余 `@deepseek-ai/*` 一律不得出现在运行时 import**（除 §1.3 列出的可内联纯库）。 | `src/client` 对其他包只做 `import type`。 |
| D9 | `dsh.client: { platform: 'web' }` | 核实无误，另可声明 `inject`（**仅信息性**，不做服务注入）、`external`（非基线模块请求）、`immediately`（一阶段预载，业务插件不要设）。 | 保持 `platform: 'web'`，不设 `immediately`。 |
| D10 | `.md` 链接"不破坏内置 documentpreview" | 内置 `text` kind 以 `priority: 'fallback'` 认领 `dsh-resource://file/[\s\S]+`，Markdown 只是其中的一个渲染器。我方若声明 `patterns: ['*.md','*.tex']`（默认 `extension` 档）会**在地址路由上压过 text 预览**，所有 `.md` 链接改开 Doc Studio；若不声明 `patterns`，则只有显式 `openResource(addr, { kind: 'doc-studio' })` 才进 Doc Studio，内置预览零影响。 | **建议**：一期不声明 `patterns`（显式 kind 打开，零侵入）；后续以用户设置项"接管 .md/.tex 链接"开启。见 §2.5。 |

---

## 1. Client 插件打包与运行时模块加载协议

### 1.1 `package.json` 声明（`packages/util/package-manifest/src/types.ts`）

```ts
export interface DshManifest {
  manifestVersion?: 1
  bundle?: DshBundleManifest          // { platforms?: string[]; patch: string | string[]; listedByDefault?: boolean }
  profile?: DshProfileManifest
  client?: DshClientManifest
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

校验逻辑 `packages/client/modules/src/client/manifest.ts#parseDshClient`：`platform` 必须为 string；`inject`/`external` 必须为 string[]；`immediately` 必须为 boolean。**声明了 `dsh.client` 就必须有 `./client` export**（README《Declaring a client plugin》：the scan throws without one）。解析器 `stripClientSuffix`：`<pkg>/client` 与 `<pkg>` 解析到同一模块行。

内置 dsh-doc Skill 的官方模板（`templates/decoration/package.json`）：

```json
{
  "name": "@local/my-decoration", "type": "module", "private": true,
  "exports": { ".": "./index.js", "./client": "./client.js" },
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" },
           "client": { "platform": "web", "immediately": true,
                       "inject": ["@deepseek-ai/dsh-client-ui-conversation"] } }
}
```

`cordis.patch.yml`（`templates/decoration/cordis.patch.yml`）：

```yaml
- insert:
    - id: my-decoration
      name: '@local/my-decoration'
```

> 注意：模板的 `immediately: true` 是装饰类示例；`packages/client/AGENTS.md`《New plugin package checklist》第 3 条明确 `immediately: true only for stage-one-prefetch infrastructure rows`，业务插件不要设。

### 1.2 `window.__ModuleLoader__` 精确签名

注入源码 `packages/client/modules/src/index.ts#bootInjections`（L623-641，内联在 `<head>`）：

```js
const pendingQueue=[]
window.__ModuleLoader__={
  mode:"queue",           // 'queue' | 'live'
  pendingQueue,           // ClientBundleRegistration[]
  load(registration){ pendingQueue.push(registration) },   // queue 态；live 态直接注册
  create(options){ … }    // 仅 web boot 内核调用一次，插件勿碰
}
```

类型 `packages/client/modules/src/client/manifest.ts`：

```ts
export interface ClientModuleLoaderTarget {
  mode: 'queue' | 'live'
  pendingQueue: ClientBundleRegistration[]
  load(registration: ClientBundleRegistration): void
  create(options: ClientModuleCreateOptions): ClientModuleSystem
}
```

注册体 `packages/util/package-manifest/src/client-module.ts`：

```ts
export type ClientModuleFactory = (require: ClientBundleRequire) => Record<string, unknown>
export interface DshClientModuleManifest {
  readonly id: string            // == 包名（Entry name == package name）
  readonly chunk?: string        // 包内分块 './client.<name>.js' 时存在
  readonly deps?: readonly string[]
  readonly factory: ClientModuleFactory
  readonly meta?: ClientModuleMetaFactory   // () => ({ stylesheets?: Record<path, { text(ctx) }> })
}
export interface ClientBundleRequire {
  (specifier: string): unknown                 // 同步：只能取已到达的模块表项或已注册的同包分块
  async(specifier: string, options?: ClientAsyncRequireOptions): Promise<unknown>
  asset(reference: string): string
}
```

**行为要点**（`packages/client/modules/README.md`《Lazy-CJS model》+ `src/client/system.ts#register/materialize`）：
- 执行 bundle 只**注册**工厂，不执行模块体；首次 `import/require` 才 `factory(require)` 物化并缓存。
- 同一 `id` 重复注册抛 `duplicate factory registration`；`require` 未命中模块表抛 `require("x") missed the module table`；同步 require 环抛 `require cycle`。
- 插件导出如何被识别：`vendor/loader/src/index.ts#unwrapExports` → `exports.default ?? exports`，若 `__esModule` 再 `exports.default ?? exports`。因此工厂返回 `{ name, inject, apply }` 或 `{ default: {…} }` 均可；esbuild CJS 产物若同时带 `__esModule:true` 与 `default`，会被解成 `default`，**务必保证解包后对象含 `apply`**。
- 顶层**禁止副作用**：注册必须在 `apply` 内经 `ctx.slots.register`/`ctx.effect`（AGENTS.md《Directory regime》）。

### 1.3 宿主模块表：可 `external` 的完整基线清单

`packages/client/web/src/platform.ts`（逐字）：

```ts
export const PLATFORM_MODULES = [
  'react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', '@deepseek-ai/cordis',
  'zod', '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
] as const
export const PRELOADED_CLIENT_EXTERNALS = [ ] as const
```

规则（`packages/client/AGENTS.md`《Shared modules and the module graph》）：
1. 基线对每个动态 bundle **隐式**生效，不要在 `dsh.client.external` 重复声明。
2. `dsh.client.external` 不是业务插件依赖机制：`a feature plugin may request only rows under packages/api/`。
3. 其余三方库（CM6、KaTeX、Mermaid、markdown-it 等）**私有内联**即可（"Silence means a private copy"）。
4. 其余 `@deepseek-ai/*` 运行时值 import 一律违规（purity gate），**例外白名单**可内联（`packages/client/tsdown.client.ts#INLINE_SAFE`）：`dsh-util-workspace-path`、`dsh-file-reference`、`dsh-fs-patch`、`dsh-session`、`dsh-llm`、`dsh-tools`、`dsh-brand`、`dsh-error`、`dsh-util-*`（code-language/crypto/text-search/time/values）、`@deepseek-ai/dsh-api-session-controller/client/directories`、`cosmokit`、`schemastery` 等。→ `sessionFileAddress/parseFileAddress/fileAddressFor`（`dsh-util-workspace-path`）与 `sessionDirectory`（`…/client/directories`）可被 `src/client` **值 import 并内联**，其余 DSH 包仅 `import type`。
5. 外部插件需自行保证版本：`Built-in and installed browser plugins in the same page receive the same module instances. The module table does not negotiate versions per plugin.`

### 1.4 构建输出形态（供 `scripts/build-client.mjs`）

官方预设 `packages/client/tsdown.client.ts` 产物：CJS 闭包工厂，`window.__ModuleLoader__.load({ id, factory, meta })`，`require` 解析外部。手写 esbuild 等价模板：

```js
// scripts/build-client.mjs 产出形态（示意）
window.__ModuleLoader__.load({
  id: 'dsh-doc-studio',
  factory(require) {
    const React = require('react');                 // 基线，external
    const { EditorView } = require_cjs();           // 私有内联代码
    function apply(ctx) { /* 仅在此注册 slots / effect */ }
    return { name: 'dsh-doc-studio', inject: ['slots', 'sidebarRightTabs', 'sidebarRight'], apply };
  },
  meta() { return { stylesheets: { 'src/client/typography.css': { text: () => CSS_TEXT } } }; },
});
```

- `id` **必须等于** `package.json.name`（"Entry name == package name"）。
- 包内动态 import 编译成 `require.async('./client.<name>.js')`，分块由 `/plugins/<pkg>/client.<name>.js` 提供；一期建议单文件不分块。
- 资源（图片/字体）：需 `"./assets/*": "./lib/assets/*"` export，经 `/plugins/<pkg>/assets/` 提供，允许扩展名仅 `.svg .png .webp .jpg .jpeg .woff2 .woff .ttf .otf`（README《Package assets》）。

### 1.5 CSS 注入（CM6 样式、KaTeX、字体）

三种上游认可做法，按优先级：

1. **注册体 `meta.stylesheets`（推荐，renderer 托管生命周期）**：`packages/client/ui-renderer/README.md` L61-63：`DocumentStyles` 在 React 挂载前安装，每个表为 `<style data-plugin="<pkg>" data-path="<key>">`；插件禁用/HMR 驱逐时同步移除；`record.isolation.style` 为真时自动包 `@scope`。CM6 基础样式（`@codemirror/view` 的 `baseTheme` 已自带注入，但 `EditorView` 自身在 shadow/iframe 中才会需要手动）与 `typography.css` 走此通道：
   ```js
   meta: () => ({ stylesheets: { 'src/client/typography.css': { text: () => typographyCss } } })
   ```
   `text(context)` 内可用 `context.asset(ref)` 解析字体引用。**禁止**顶层 `@import`/`@namespace`（style 隔离下无法安装）。
2. **`apply` 内 `ctx.effect` 挂 `<style>`**：返回清理函数（Skill `ui-plugin.md`：Register styles inside `apply` with `ctx.effect` and return their cleanup functions）。
3. **组件内渲染 `<style>` 元素**（组件局部样式，卸载即移除）。

KaTeX 字体事实：宿主 `packages/client/ui-primitives/src/client/markdown/MarkdownText.tsx:25` 已 `import 'katex/dist/katex.min.css'`（宿主 `katex ^0.18.7`，`ui-primitives/package.json:47`），即页面通常**已装** `.katex` 全局样式与字体。稳妥方案：`scripts/build-client.mjs` 仍把 `katex/dist/katex.min.css` 连同 `.woff2` 以 data URL 内联进 `meta.stylesheets`（esbuild `loader: { '.woff2': 'dataurl', '.woff': 'empty', '.ttf': 'empty' }`，约 +350 KB），规则重复无害且不依赖宿主是否加载过 Markdown 渲染器；M1 实测若确认宿主已有，再裁掉。
不得：往 `document.body` 追加第二个应用根、替换 app root、读其他插件 DOM（Skill `ui-plugin.md`）。

---

## 2. 原生右侧分栏契约 `@deepseek-ai/dsh-client-ui-sidebar-right`

包：`packages/client/ui-sidebar-right`，`exports` 含 `./client`（类型 + `lib/client.js`）。**类型请从 `@deepseek-ai/dsh-client-ui-sidebar-right/client` 引**（包根 `types` 与 `./client` 同一文件，AGENTS.md《Hand-written package roots》）。

### 2.1 服务与 `inject`

`packages/client/ui-sidebar-right/src/client/index.ts`：

```ts
declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Right-Sidebar navigation and presentation face. */
    sidebarRight: SidebarRightController       // ISidebarRight
    /** Right-Sidebar tab-type registry (stage one of a tab type's registration). */
    sidebarRightTabs: SidebarRightTabRegistry
  }
}
```

两个服务由该插件在 `apply` 顶层 `ctx.reflect.provide`（非 effect 内），所有页面共享一个实例。我方 Client 插件 `inject` 最小集：

```ts
export const inject = ['slots', 'sidebarRightTabs', 'sidebarRight', 'sessions', 'locale']
```

- `slots`：注册 body 必需。
- `sidebarRightTabs` / `sidebarRight`：类型注册与导航。
- `sessions`：取活跃会话与工作目录（§4）；`conversation.input.for()` 也需要（§3）。
- `locale`：仅当注册时声明 `locale: NS`（见 §5.3）；否则可不注入。
- 若使用 `ctx.conversation.input`，需再注入 `'conversation'`（由 `ui-conversation` 提供，`packages/client/ui-conversation/src/client/service.ts:158`）。

上游同类插件的实际 `inject`（`ui-sidebar-documentpreview/src/client/index.ts`）：
`['slots', 'locale', 'sidebarRightTabs', 'remote', 'remote.workspaceFiles', 'configForms', 'resources', 'fileDrag']`。

### 2.2 阶段一：`ctx.sidebarRightTabs.register(definition)`

`packages/client/ui-sidebar-right/src/client/tab-registry.ts`（逐字，删注释）：

```ts
export type SidebarRightTabPriority = 'extension' | 'builtin' | 'fallback'   // 默认 'extension'

export interface SidebarRightGuideEntry {
  readonly commandId?: ShortcutCommandId
  readonly id: string                 // provider 内唯一
  readonly order: number              // 跨所有 type 的升序位置
  readonly title: () => string
  readonly description?: () => string
  readonly icon?: ComponentType<IconProps>
}

export interface SidebarRightTabDefinition {
  readonly id: string                 // 必填，实现身份，全局唯一，重复 throw；也是 body/title 的 key
  readonly kind: string               // 必填，openTab 的参数
  readonly multiple?: boolean         // 每次 open 独立实例（如 terminal）
  readonly keepMounted?: boolean      // 访问过的 body 跨 Tab/Session 切换保留挂载
  readonly patterns?: readonly string[]  // 资源地址 glob；页面型省略
  readonly priority?: SidebarRightTabPriority
  readonly canOpen?: (address: string) => boolean
  readonly title: (address: string) => string   // 必填，开 Tab 时捕获为 chip 文本
  readonly guide?: readonly SidebarRightGuideEntry[]
}

register(definition: SidebarRightTabDefinition): () => void   // 返回幂等 disposer，须包在调用方 ctx.effect 内
```

规则：
- `patterns` 含 `:` → 匹配整个地址（`dsh-resource://file/**`）；不含 → 匹配 URI path 任意深度、忽略大小写、含点文件（`*.md`）；非 URI 地址不匹配任何 pattern。
- 一个 `kind` 可同时持一个 `builtin` + 一个 `extension`（extension 生效，builtin 遮蔽）；`fallback` 不与任何共存；其他冲突 throw。
- 地址路由排序：band（extension 3 > builtin 2 > fallback 1）→ 匹配 pattern 长度 → 注册顺序；`canOpen` 否决。
- `claim(address, kind?)`：**显式给 `kind` 时跳过 glob，仅检查 `canOpen`** —— 这是 D10 "零侵入显式打开" 的依据。

### 2.3 阶段二：`sidebar.right.pane.tab` 插槽

`packages/client/ui-sidebar-right/src/client/contract/slots.ts`：

```ts
interface SlotMap {
  'sidebar.right.pane.tab':       { kind: 'keyed'; scope: 'session'; hookContext: TabHookContext; inject: SidebarRightTabInjected }
  'sidebar.right.pane.tab.title': { kind: 'keyed'; scope: 'session'; hookContext: TabHookContext; inject: SidebarRightTabInjected }
  'sidebar.right.tab.menu.item':  { kind: 'list'; scope: 'session'; owner: SidebarRightTabMenuOwnerProps }
  'sidebar.right.tab.guide': …    // chain，替换 guide 内容（不需要）
}
export interface SidebarRightTabInjected {
  hooks: { tabInfo: SlotHookFactory<'sidebar.right.pane.tab', UseSidebarRightTabInfo> }
}
export type UseSidebarRightTabInfo = () => SidebarRightTabInfo
export interface SidebarRightTabInfo {
  readonly sidebar: { readonly expanded: boolean; readonly fullscreen: boolean }
  readonly panel: { readonly id: PaneId; readonly isFloating: boolean }
  readonly tab: TabRecord & {
    readonly refreshShortcut?: ShortcutCatalogEntry | undefined
    readonly visible: boolean
    readonly navigation: SidebarRightTabNavigation   // { address, params, revision }
    readonly signal: AbortSignal                     // 仅记录消失/插件卸载时 abort；关闭侧栏/切会话不 abort
    readonly actions: SidebarRightTabActions         // bindCommands / openResource / openTab / close
  }
}
```

`useTabInfo` 由 seat 的 `inject.hooks.tabInfo` 工厂生成，框架转为组件 prop **`useTabInfo`**（不是全局 Hook，不在包导出中；`ui-sidebar-documentpreview/src/client/TextPreview.tsx:60` `const { tab, panel } = useTabInfo()`）。

**Body 组件 Props 组合**（上游范式，`TextPreviewProps`）：

```ts
import type { PropsRuntime, InjectFace, PropsLocale, PropsRenderSlots, PropsRenderFactories, PropsStore } from '@deepseek-ai/dsh-client-ui-slots/client'

export type DocStudioBodyProps = PropsRuntime<'sidebar.right.pane.tab'> & PropsLocale<'docStudio'>
// PropsRuntime 已含：SessionStandardProps(sessionId, useSession, useProjection, useAccess) + GlobalStandardProps(useSessions…)
//                  + InputActions(ui-conversation 提供) + useTabInfo

export function DocStudioBody({ useTabInfo, sessionId, inputActions, t }: DocStudioBodyProps) {
  const { tab, sidebar } = useTabInfo()
  // tab.kind / tab.id / tab.title / tab.contentId(== navigation.address) / tab.navigation.params / tab.signal / tab.actions
  // sessionId: 该 Tab 所属会话（可能是后台会话；tab.visible 为 false 时不可见）
}
```

注册（`ui-sidebar-documentpreview/src/client/index.ts` 范式）：

```ts
ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
  { name: 'sidebar.right.pane.tab', key: DOC_STUDIO_ID, locale: NS },   // key == definition.id
  DocStudioBody,
)), 'dsh-doc-studio: body')
ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register(
  { name: 'sidebar.right.pane.tab.title', key: DOC_STUDIO_ID },
  DocStudioTitle,   // ({ useTabInfo }) => <>{icon}{tab.title}</>
)), 'dsh-doc-studio: title')   // 可选；不注册则显示 definition.title(address) 捕获文本
```

`ctx.slots.register(options, component)` 的 `options`（`packages/client/ui-slots/src/client/index.ts#ErasedOptions`）：`name`（必填）、`key`（keyed）、`id` + `order`（list）、`select`（chain）、`label`、`locale`、`store`、`children`、`inject: (sessionId, actions) => Record`、`registrant`。**必须用 `ctx.slots.inject(slotName, () => ctx.slots.register(...))`**：`a bare slots.register into an undeclared slot remains an error`；`inject` 等待声明出现、声明消失时撤回贡献、重新声明后重跑（AGENTS.md checklist 第 4 条）。多个贡献需原子安装时返回 generator `function* () { yield …; yield … }`。

### 2.4 导航：`ctx.sidebarRight`（`ISidebarRight`，`service.ts:224-303`）

```ts
export interface ISidebarRight {
  readonly mounted: ObservableSnapshot<SessionId | undefined>   // 屏幕上会话；全局面板占据主栏或无会话时 undefined
  openResource(address: string, options?: SidebarRightOpenResourceOptions): void
  openContent<K>(kind: K, content: SidebarRightTabParamsMap[K], options?: { key?: string; destination?: 'sidebar' | 'float' }): void
  openTab<K extends string>(kind: K, options?: SidebarRightOpenTabOptions<K>): void
  close(tabId: TabId): void
  hide(tabId: TabId): void          // 浮动 tab → 关闭；停靠 tab → 折叠整列
  active(): TabRecord | undefined
  isExpanded(): boolean
  toggleExpanded(): void
  focus(tabId: TabId): void
  split(paneId?: PaneId): PaneId | undefined
  float(tabId: TabId, rect?: FloatRect): void
  dock(paneId: PaneId): void
  focusedTarget(element?: Element | null): SidebarRightTarget | undefined
  commandTarget(element?: Element | null): SidebarRightTarget | undefined
  openTabFromTarget(kind: string, target: SidebarRightTarget): void
  canCloseTarget(target): boolean
  closeTarget(target): 'closed' | 'unavailable' | 'stale'
  isTargetCurrent(target): boolean
  splitBlock(target): 'stale' | 'collapsed' | 'float' | 'empty' | 'budget' | 'width' | undefined
  toggleFullscreen(target: SidebarRightTarget): void
}
export interface SidebarRightPlacement {
  readonly paneId?: PaneId; readonly preferNewPane?: boolean
  readonly replaceTab?: TabId       // 注意：service 内部按 TabId 用；tab.actions.openTab 传 true 替换自身
  readonly revealIfOpened?: boolean
}
export interface SidebarRightOpenResourceOptions extends SidebarRightPlacement {
  readonly kind?: string            // 指定打开类型，跳过 glob，仍过 canOpen
  readonly params?: SidebarRightResourceParams   // 按 dsh-resource://<type> 合并声明；到达 body 为 tab.navigation.params
  readonly destination?: 'sidebar' | 'float'
}
export interface SidebarRightOpenTabOptions<K extends string = string> extends SidebarRightPlacement {
  readonly params?: SidebarRightTabParamsFor<K>  // 按 kind 合并声明
}
```

- 任何写操作在 `mounted === undefined` 时 **throw** `sidebarRight: no session surface is mounted`（`require()`），调用前判空。
- `openResource`/`openTab` 都会**展开右栏**（浮动面板除外）；同 `(kind, contentId)` 已开则聚焦（可 `revealIfOpened: false` 允许重复）；页面型每 pane 去重；`multiple: true` 的 kind 每次 `openTab` 生成 `${pageAddress(kind)}/${uuid}` 独立地址。
- 地址非 `dsh-resource://` 前缀、无类型认领、kind 未注册 → throw（wiring mistake）。
- 布局持久化在 `localStorage['dsh.sidebar-right.v1.<sessionId>']`，Provider 自行恢复内容（"Providers restore their own content from the retained tab identity and resource address"）→ Doc Studio 需在 body 挂载时按 `tab.contentId` 重新读盘。
- 可声明参数类型（declaration merge，范式见 `ui-sidebar-documentpreview/src/client/index.ts:92-101`）：

```ts
declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' {
  interface SidebarRightTabParamsMap { 'doc-studio': { readonly file?: string; readonly line?: number } }
  interface SidebarRightResourceParamsMap { /* file: 已由 documentpreview 声明 { line?: number } */ }
}
```

### 2.5 打开指定文档的推荐写法与 `documentpreview` 兼容

文件资源地址语法（`packages/util/workspace-path/src/file-address.ts`）：
- `dsh-resource://file/session/<sessionId>/<path>`：相对该 Session 工作区根或绝对路径，逐段 `encodeURIComponent`（`:` 保留）。
- `dsh-resource://file/absolute/<path>`：绝对路径，去掉前导 `/`。
- 构造：`sessionFileAddress(sessionId, path)`；`fileAddressFor(sessionId, cwd, path)`（`index.ts:93`）；解析：`parseFileAddress(address)` → `{ scope, sessionId?, path }`。

```ts
import { sessionFileAddress, parseFileAddress } from '@deepseek-ai/dsh-util-workspace-path'   // 可内联纯库

// 定义：零侵入（不声明 patterns，不参与地址自动路由）
ctx.effect(() => ctx.sidebarRightTabs.register({
  id: 'dsh-doc-studio', kind: 'doc-studio',
  canOpen: a => { const f = parseFileAddress(a); return f !== undefined && /\.(md|markdown|tex)$/i.test(f.path) },
  keepMounted: true,
  title: a => decodeURIComponent(a.slice(a.lastIndexOf('/') + 1)),
  guide: [{ id: 'open', order: 100, title: () => t('guide.title'), description: () => t('guide.desc'), icon: DocIcon }],
}), 'dsh-doc-studio: tab type')

// 打开工作台首页（页面型）
ctx.sidebarRight.openTab('doc-studio', { params: { file: 'docs/x.md' } })

// 打开并定位文档（资源型，显式 kind）
ctx.sidebarRight.openResource(sessionFileAddress(sessionId, 'docs/x.md'), { kind: 'doc-studio', params: { line: 12 } })
// body 内：tab.navigation.address == contentId → parseFileAddress(...).path；tab.navigation.params.line
```

**接管 `.md/.tex` 链接（可选，二期设置项）**：在定义上加 `patterns: ['*.md', '*.markdown', '*.tex']`（默认 `extension` 档）。因 `text` kind 为 `fallback`，所有文件链接将改由 Doc Studio 认领；`canOpen` 返回 false 时自动回退 text 预览，故可用 `canOpen` 实现"仅工作区内 .md/.tex"等条件。`openResource(addr, { kind: 'text' })` 仍可显式回到内置预览。

### 2.6 其他可用座位

- `sidebar.right.tab.menu.item`（list, session）：向 Tab 右键菜单追加内容级动作，owner props `{ tab: TabRecord; dismiss: () => void }`，动作后必须 `dismiss()`。
- `registerCloseHandler(kind, handler)`：关闭/替换前同步清理（`ui-sidebar-right/README.md`《The Tab domain》），Tab 内未保存编辑可在此拦截（throw 保留 tab）。
- `tab.actions.bindCommands({ refresh })`：把 `page.refresh` 快捷键绑到本页。
- `conversation.session.header.corner` 已被展开按钮占用（single），勿注册。

---

## 3. 左侧 Composer 注入桥接契约 `@deepseek-ai/dsh-client-ui-conversation`

### 3.1 `InputActions`（插槽标准 Props）— `contract/input.ts`

```ts
export interface InputActions {
  /** @returns whether editing accepted it. */
  insertQuote(text: string, summary?: QuoteSummary): boolean
  /** @returns a revision-guarded copy of the current editor selection. */
  captureInsertion(): TokenSpan
  /** @returns false when the draft changed or submission locked the editor. */
  insertText(text: string, span: TokenSpan): boolean
  setDraft(text: string): void            // 整体替换草稿（移除引用 chip）
  persistDraft(): void
  addAttachments(ids: readonly DraftAttachmentId[]): boolean
  removeAttachment(id: DraftAttachmentId): void
  pruneAttachments(ids: readonly DraftAttachmentId[]): void
  submit(): void
}
export interface TokenSpan { readonly start: number; readonly end: number; readonly draftRev: number }
```

`QuoteSummary`（`ui-primitives/src/client/QuotePreview.tsx:28`）：

```ts
export interface QuoteSummary {
  readonly label: string    // 行内短标签，如「批注 ×3」
  readonly title: string    // 气泡首行，如文件路径
  readonly detail?: string  // 气泡次行，如行号范围
  readonly body: string     // 正文（评语），行内与气泡完整显示
}
```

注意：**`InputActions` 没有 `focus()`**；聚焦需走 `SessionInput.focus()`（§3.2）或 `ctx.sessions.scope(sessionId)`。

### 3.2 `SessionInput`（服务面）— `ctx.conversation.input.for(actx)`

```ts
export interface SessionInput extends InputTarget {
  insertQuote(text: string, summary?: QuoteSummary): boolean
  setDraft(text: string): void
  addAttachments(ids: readonly DraftAttachmentId[]): boolean
  addReferences(references: readonly ReferenceInsert[]): boolean   // 插入文件引用 chip，不替换文本
  canInsertReferences(): boolean
  removeAttachment(id: DraftAttachmentId): boolean
  pruneAttachments(ids: readonly DraftAttachmentId[]): void
  submit(mode?: InputSubmitMode, source?: 'click' | 'enter'): void
  notify(level: 'info' | 'error', text: string): void
  focus(): void                       // 把键盘焦点交还 Composer
  readonly state: SnapshotStore<InputState>   // { draft, phase: 'plain'|'adjudicating'|'claimed'|'submitting'|'sending', … }
}
export interface SessionInputResolver {
  for(actx: Context): SessionInput          // actx 必须是 session-scope ctx
  requestDraftInitialization(binding: SessionBinding, options): DraftInitializationResult
}
```

上游用法范式（`ui-reference/src/client/context-menu.ts:21-53`）：

```ts
const binding = ctx.sessions.binding(sessionId)        // root ctx 即可
if (binding === undefined) return                       // 该会话未被保留（无 Composer 实例）
const input = ctx.conversation.input.for(binding.ctx)
if (!input.canInsertReferences()) …
input.insertQuote(text, { label: '批注', title: 'docs/x.md', detail: 'L12–L40', body: comment })
input.focus()
```

`phase !== 'plain'` 时（判定/提交/发送中）编辑器只读，`insertQuote`/`insertText` 返回 false。

### 3.3 右侧 Tab 能否直接拿到？— **能**

- `ui-conversation/src/client/apply.ts:319-333`：`ctx.uiSession.provide({ hooks: ['conversation', 'input'], props: ['inputActions'], resolve: binding => ({ …, props: { inputActions: shell.actions } }) })`。
- `ui-slots/src/client/index.ts:247` `ScopeStandardProps<'session'> = SessionStandardProps & GlobalStandardProps`，`PropsRuntime = OwnerOf & KeyPropsOf & ScopeStandardProps & …`。
- `sidebar.right.pane.tab` 为 `scope: 'session'` ⇒ Body 组件 props 直接含 `inputActions` 与 `sessionId`。

`insertQuote(text, summary)` 的语义：`text` 作为 Markdown blockquote 进入发送消息；`summary` 仅决定 Composer 内显示。因此"精简指针指令"应把**真正要发给模型的文本**放 `text`，`summary` 只是展示摘要。

### 3.4 `conversation.input.left` 隐藏桥接模板（备用，一期不需要）

`ui-conversation/src/client/contract/slots.ts:314`：`'conversation.input.left': { kind: 'list'; scope: 'session' }`（Composer 工具行左侧紧凑控件）。零占位桥接：

```tsx
import { useEffect } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'

// 插件内共享信号（apply 顶层创建）
export const bridge = { queue: [] as Array<() => void>, flush: undefined as (() => void) | undefined }

export function ComposerBridge(props: PropsRuntime<'conversation.input.left'>) {
  const { inputActions, sessionId } = props
  useEffect(() => {
    bridge.flush = () => { for (const job of bridge.queue.splice(0)) job(inputActions) }
    bridge.flush()
    return () => { bridge.flush = undefined }
  }, [inputActions, sessionId])
  return null
}
// apply: ctx.effect(() => ctx.slots.inject('conversation.input.left', () => ctx.slots.register(
//   { name: 'conversation.input.left', id: 'dsh-doc-studio-bridge', order: 0 }, ComposerBridge)))
// 右侧触发：bridge.flush ? bridge.flush(job) : bridge.queue.push(job)
```

限制：list 插槽会渲染一个列表项容器（`order` 可压到最前）；多个后台会话各自挂载一份，需按 `sessionId` 过滤。仅当 §3.2/§3.3 两条路径在实机失效才启用。

---

## 4. 前端活跃会话与工作目录

### 4.1 活跃（屏幕上）会话 `sessionId`

优先级从高到低（均在 `inject` 了对应服务后可用）：

1. `ctx.sidebarRight.mounted`：`ObservableSnapshot<SessionId | undefined>`，"the selected Session while the Conversation fills the main column, `undefined` while a global panel replaces it or no Session is selected"；在 React 渲染前变化。**与右栏导航作用于同一会话，推荐。**
2. `ctx.uiSession.adapter.current.getSnapshot().key`（`ui-sidebar-right/src/client/index.ts:99-101` 原样用法）：主绑定源。
3. `ctx.sessions.retainInfo(id).getSnapshot().retainedBy.mainView`（`ISessions.retainInfo`，`api/session-controller/src/client/contract/sessions.ts:53-64`）：等价于 architecture 的 `retainedBy.mainView > 0` 判定，但注意 `retainedBy` 不在 `sessions.list` 行上。
4. 插槽组件内：`useSessions`（GlobalStandardProps）或 prop `sessionId`（Tab 所属会话，可能非屏幕会话）。

后台会话切换不影响右栏状态：布局按 sessionId 独立持久化；`keepMounted: true` 的 body 跨会话保留挂载，`tab.visible === false` 表示不可见。

### 4.2 工作目录 `workdir / cwd`

`packages/api/session-controller/src/client/sessions/directories.ts`（纯读、可内联）：

```ts
import { sessionDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
export function sessionDirectory(sessions: ISessions, sessionId: SessionId): string | undefined
// 读取顺序：binding.session.projections.faceOf('workingDirectory') → list.projectionsBySession[id].values.workingDirectory
//          → list.byId[id].projectionValues.workingDirectory → list.byId[id].cwd
export function selectSessionDirectory(state: SessionListState, sessionId: SessionId): string | undefined   // 供 useSessions selector
```

响应式跟随：`useSession(selector)`（SessionStandardProps）或 `useSessions(s => selectSessionDirectory(s, sessionId))`。手势时刻读取用 `sessionDirectory(ctx.sessions, sessionId)`。

工作区路径解析：`resolveWorkspacePath(cwd, path)`、`pathPartsOf`、`workspaceTitleOf`、`fileAddressFor(sessionId, cwd, path)`（`dsh-util-workspace-path/src/index.ts`）。

### 4.3 同源 HTTP 调用（修正 D7）

```ts
const base = document.baseURI                      // 上游唯一约定基准；Desktop 可能是 dsh-app://app/
const res = await fetch(new URL('api/doc-studio/sync/events', base), {
  credentials: 'include',                          // 上游范式 file-upload/src/client/runtime.ts:137
  headers: { Accept: 'text/event-stream' },
  signal: tab.signal,
})
```

SSE 6s 轮转由前端以 `lastEventId` 重连；`AbortController` 绑 `tab.signal`（仅记录消失/卸载时 abort，折叠侧栏不 abort → 折叠时需自行暂停或由 `tab.visible` 决定是否拉流）。

---

## 5. 宿主视觉主题与 CM6 扩展挂载蓝图

### 5.1 主题选择器与变量命名

- 亮色：`body { … }`；暗色：`body[data-ds-dark-theme] { … }`（`ui-theme/src/styles/design-platform.css:176 / 331`）。
- 命名：`--dsw-static-*`（原子色，**不要直接用**）、`--dsw-alias-*`（语义别名，**用这些**）、`--dsw-font-*`、`--dsw-radius-*`、`--dsw-elevation-*`。规则见 `docs/web-styling.md`：`Shared --dsw-* tokens … feature components consume semantic aliases … with no literal colors`。

### 5.2 核心 token（亮 / 暗）

| 用途 | 变量 | 亮色 | 暗色 |
| :-- | :-- | :-- | :-- |
| 页面/编辑器底色 | `--dsw-alias-bg-base` | `neutral-bluish-00` = `rgb(255,255,255)` | `neutral-bluish-950` = `rgb(21,21,23)` |
| 右栏面板底色（文档预览专用） | `--dsw-alias-bg-document-preview` | `neutral-bluish-100` `rgb(235,238,242)` | `neutral-bluish-950` |
| 浮层/卡片 | `--dsw-alias-bg-layer-1/2/3` | 均 `neutral-bluish-00` | `875 / 850 / 800` = `rgb(35,35,36) / rgb(44,44,46) / rgb(53,54,56)` |
| 正文 | `--dsw-alias-label-primary` | `neutral-bluish-1000` `rgb(15,17,21)` | `neutral-bluish-50` `rgb(249,250,251)` |
| 次要/占位 | `--dsw-alias-label-secondary` | `neutral-bluish-700` `rgb(97,102,107)` | `neutral-bluish-300` `rgb(207,211,214)` |
| 三级 | `--dsw-alias-label-tertiary` | `neutral-bluish-600` `rgb(129,133,140)` | `neutral-bluish-400` `rgb(173,178,184)` |
| 文档预览文字 | `--dsw-alias-label-document-preview` | `neutral-bluish-700` | `neutral-bluish-300` |
| 链接 | `--dsw-alias-link` | `deepseek-500` `rgb(65,118,230)` | `deepseek-400` `rgb(122,170,255)` |
| 边框 L1–L4 | `--dsw-alias-border-l1…l4` | `rgba(0,0,0,.04/.10/.12/.16)` | `rgba(255,255,255,.06/.12/.16/.20)` |
| 悬停底 | `--dsw-alias-interactive-bg-hover` | `rgba(38,49,72,.06)` | `rgba(255,255,255,.08)` |
| 行内代码底 | `--dsw-alias-markdown-inline-code` | `neutral-50` `rgb(250,250,250)` | `neutral-800` `rgb(41,41,41)` |
| 代码块底 | `--dsw-alias-markdown-code-block` | `neutral-bluish-50` `rgb(249,250,251)` | `neutral-bluish-900` `rgb(27,27,28)` |
| 文档选区 | `--dsw-alias-bg-document-selection` | `color-mix(in srgb, blue-500 40%, transparent)` | 同 |
| Diff 增（行内 token 级） | `--dsw-alias-code-diff-added` | `green-500-a08` `rgb(34 197 94 / 8%)` | `green-500-a12` |
| Diff 删（行内） | `--dsw-alias-code-diff-deleted` | `red-600-a08` `rgb(236 19 19 / 8%)` | `red-400-a12` |
| Diff 增（文件级底/槽/标记） | `--dsw-alias-file-diff-added-bg / -gutter / -marker` | `rgb(230,244,231) / rgb(237,247,237) / rgb(1,162,65)` | `rgb(31,49,36) / rgb(19,32,22) / rgb(65,201,119)` |
| Diff 删（文件级） | `--dsw-alias-file-diff-deleted-bg / -gutter / -marker` | `rgb(252,230,226) / rgb(253,236,233) / rgb(186,39,35)` | `rgb(60,31,27) / rgb(40,19,14) / rgb(250,66,62)` |
| 状态：成功/错误/警告 | `--dsw-alias-state-success-primary`、`-error-primary`、`-warn-primary` | `green-600` / `red-600` / amber-600 | `green-400` / `red-400` / … |
| 强调/品牌 | `--dsw-alias-brand-primary` | `neutral-bluish-1000` | `neutral-bluish-50` |
| 聚焦环 | `--dsw-focus-ring-color`、`--dsw-focus-ring-width` | （`ui-theme/src/styles/focus.css`） | |
| 圆角 | `--dsw-radius-xs/sm/md/lg/xl/panel` | `4/8/12/16/20/28px`；`--dsw-corner-shape: superellipse(1.5)`（`corner-shape.css`） | |
| 阴影 | `--dsw-elevation-soft / -panel / -prominent / -stroke` | | |

完整列表：`packages/client/ui-theme/src/styles/design-platform.css`（517 行，`body` 与 `body[data-ds-dark-theme]` 两段）、`gradient-shadow-text.css`（字体 token）、`scrollbar.css`、`focus.css`、`corner-shape.css`。

### 5.3 字体与排版 token

```css
/* base.css */
--dsh-font-family-text-default: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Helvetica Neue', Helvetica, Arial, sans-serif;
--dsw-font-family: var(--dsh-font-family-text, var(--dsh-font-family-text-default)), var(--dsh-font-family-text-default);   /* body 上，用户字体列表优先 */
--dsh-font-family-code-default: 'SF Mono', 'JetBrains Mono', 'Fira Code', Consolas, 'Liberation Mono', Menlo, Courier, 'PingFang SC', 'Microsoft YaHei';
--ds-font-family-code: var(--dsh-font-family-code, var(--dsh-font-family-code-default)), var(--dsh-font-family-code-default);
--ds-ease-in-out: cubic-bezier(0.4, 0, 0.2, 1);  --ds-transition-duration: 0.2s;  -fast: 0.1s;  -slow: 0.3s;
/* gradient-shadow-text.css:93-97, 206 */
--dsw-font-markdown-base: var(--dsh-content-font-size, 14px) / calc(24px + var(--dsh-content-font-delta)) var(--dsw-font-family);
--dsw-font-markdown-base-line-height: calc(24px + var(--dsh-content-font-delta));   /* 用户可调字号/行距，跟随 */
--dsw-font-base-16: 16px/24px var(--dsw-font-family);
```

代码字体栈刻意不带裸 `monospace` 尾（Windows CJK 回退 SimSun）；`typography.css` 的 `.cm-content`、`.tex` 命令一律用 `var(--ds-font-family-code)`。中文正文行高可用 `--dsw-font-markdown-base-line-height`，再按需 `max()` 抬到 1.75。

### 5.4 `typography.css` 骨架建议

```css
.ds-studio {                       /* 右栏 Tab body 根 */
  background: var(--dsw-alias-bg-document-preview);
  color: var(--dsw-alias-label-document-preview);
  font: var(--dsw-font-markdown-base);
}
.ds-studio .cm-editor { background: transparent; color: var(--dsw-alias-label-primary); }
.ds-studio .cm-scroller { font-family: var(--dsw-font-family); line-height: max(var(--dsw-font-markdown-base-line-height), 1.75em); }
.ds-studio .cm-content { caret-color: var(--dsw-alias-brand-primary); }
.ds-studio .cm-selectionBackground, .ds-studio .cm-editor.cm-focused .cm-selectionBackground { background: var(--dsw-alias-bg-document-selection); }
.ds-comment-mark                 { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 14%, transparent); }
.ds-comment-card                 { background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l2);
                                   border-radius: var(--dsw-radius-md); box-shadow: var(--dsw-elevation-panel); }
.ds-diff-added .cm-line           { background: var(--dsw-alias-file-diff-added-bg); }
.ds-diff-deleted .cm-line         { background: var(--dsw-alias-file-diff-deleted-bg); }
.cm-tooltip.ds-cmdk               { background: var(--dsw-alias-hovercard-bg); border: 1px solid var(--dsw-alias-border-l3);
                                   border-radius: var(--dsw-radius-md); box-shadow: var(--dsw-elevation-prominent); }
```

- 不写任何字面色；主题切换由 `body[data-ds-dark-theme]` 变量翻转自动生效，CM6 `EditorView.theme({}, { dark: false })` 不要写死暗色，若需 `dark` 标志用 `matchMedia` 或 `MutationObserver` 监听 `body` 属性并放进 `Compartment`。
- 字号/行距跟随 `--dsh-content-font-size` / `--dsh-content-font-delta`（用户设置）。
- 右栏"takes the conversation's ground colour and content font sizes rather than a raised layer of its own"（README）→ 用 `bg-document-preview` 而非 `bg-layer-*`。
- 可见文案走 locale：`ctx.locale.register(NS, { zh, en })` + 注册时 `locale: NS` + 组件 `t(key)`；无 locale 的 Cordis-free 原语必须传完整 label props。

### 5.5 CM6 挂载结构

```tsx
export function DocStudioBody({ useTabInfo, sessionId, inputActions, t }: DocStudioBodyProps) {
  const { tab, sidebar, signal } = useTabInfo()
  const file = parseFileAddress(tab.contentId)          // 资源型；页面型需从 tab.navigation.params.file 取
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const view = new EditorView({ parent: ref.current!, state: createState(...) })
    return () => view.destroy()
  }, [tab.id])
  // 数据流：sessionDirectory(ctx.sessions, sessionId) → POST api/doc-studio/open { sessionId, path }
  // 外部变更：SSE(api/doc-studio/events, lastEventId) → unifiedMergeView Compartment
  // 批注交接：inputActions.insertQuote(pointerPrompt, { label, title: file.path, detail: 'L12–L40', body })
}
```

`@codemirror/*`、`codemirror-lang-latex`、`@codemirror/merge`、`katex`（JS）、`mermaid`、`markdown-it` 全部私有内联进 `client.js`；仅 §1.3 十个基线 external。`react`/`react-dom` 必须 external 以共享宿主实例（否则 Hooks 报 invalid hook call）。

---

## 6. 核验证据

```
$ git clone --depth 1 https://github.com/deepseek-ai/deepseek-harness.git /tmp/dsh-upstream-client-ref
[exit code: 0]
$ git log -1 --format='%H %cd'   → 841f76d3c51966375ebed9b25512ebce4ac02079 Sat Nov 28 19:40:37 2026 +0800
$ grep -rn "toStringTag" packages/client/modules/src packages/client/web/src   → 无命中（D1）
$ grep -rn "inputActions" packages/client/ui-conversation/src/client/apply.ts → L320 props: ['inputActions'], L331 props: { inputActions: shell.actions }（D4）
```

本文档未触碰仓库其他文件；未读取 `~/.dsh`。上游只读目录 `/tmp/dsh-upstream-client-ref` 保留供 ds开发 合并核对，可随时删除。
