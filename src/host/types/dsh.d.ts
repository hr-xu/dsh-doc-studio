/**
 * Minimal, non-invasive type declarations for the `@deepseek-ai/*` peers.
 *
 * The peers are supplied by the running DSH installation (peerDependencies: "*") and are not
 * installable from the public registry, so the Host sources compile against this thin mirror of
 * the contracts verified in docs/STEP0-HOST-CONTRACT.md (upstream deepseek-harness @ 841f76d).
 * Only what `src/host` touches is declared; shapes follow upstream `.d.ts` verbatim.
 */

declare module "@deepseek-ai/cordis" {
  export interface Context {
    /** Call `ctx.logger(name)` for a named logger. */
    logger(name: string): { info(...args: unknown[]): void; warn(...args: unknown[]): void; error(...args: unknown[]): void };
    /** Cordis effect: return value is the disposer run when the plugin fiber unloads. */
    effect(callback: () => () => void, label?: string): () => void;
    /** Optional service lookup: undefined when the service is not registered (this fork has no optional `inject`). */
    get<T = unknown>(name: string): T | undefined;
    connection: import("@deepseek-ai/dsh-client-connection").HostConnectionHandle;
    tools: import("@deepseek-ai/dsh-tools").ToolsService;
    skills: import("@deepseek-ai/dsh-skill").SkillRegistry;
    llm?: import("@deepseek-ai/dsh-llm").LlmRuntime;
    agentDefaultModel?: { currentSelection(): { provider: string; model: string; reasoningEffort?: string } };
  }
}

declare module "@deepseek-ai/dsh-llm" {
  /** Declared auxiliary request purpose of this plugin (packages/llm/llm/src/types.ts: LlmRequestPurposeMap). */
  export interface LlmRequestPurposeMap {
    "inline-edit": "inline-edit";
  }
  /** Exact model-facing blocks (`packages/llm/llm/src/message.ts` MessageBase.content) — never a plain string. */
  export interface TextContentPart {
    type: "text";
    text: string;
  }
  export interface RequestMessage {
    role: "user" | "assistant";
    content: readonly TextContentPart[];
  }
  export interface StreamChunk {
    type: "block-start" | "block-end" | "usage" | "text-delta" | "reasoning-delta" | "tool-call-delta" | "finish";
    text?: string;
    reason?: { kind: "stop" | "tool-calls" | "max-tokens" | "aborted" | "error"; failure?: { code?: string; message?: string } };
  }
  export interface GenerateOptions {
    provider: string;
    model: string;
    system?: string;
    messages: RequestMessage[];
    signal?: AbortSignal;
    purpose?: "inline-edit";
    reasoningEffort?: string;
    maxTokens?: number;
    temperature?: number;
  }
  export interface LlmRuntime {
    stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
    listProviders(): Array<{ id: string; name: string }>;
    /** Provider model catalog (adapter-owned; may be unavailable for a route). */
    listModels?(provider: string): Promise<Array<{ provider: string; id: string; name: string; description?: string; inputModalities?: readonly string[]; badge?: { text: string | Readonly<Record<string, string>>; tone?: string } }>>;
    /** Model capabilities including supported reasoning efforts (optional on older hosts). */
    resolveModelInfo?(provider: string, model: string): Promise<{ reasoning?: { efforts?: ReadonlyArray<{ id: string }> }; defaultMaxTokens?: number } | undefined>;
  }
  export interface ToolSchema {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
    deferLoading?: true;
  }
  export interface TextBlock {
    type: "text";
    text: string;
  }
  export type ContentBlock = TextBlock;
}

declare module "@deepseek-ai/dsh-tools" {
  import type { ContentBlock, ToolSchema } from "@deepseek-ai/dsh-llm";
  export interface JsonSchemaNode {
    type?: "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";
    oneOf?: JsonSchemaNode[];
    properties?: Record<string, JsonSchemaNode>;
    required?: string[];
    additionalProperties?: boolean;
    items?: JsonSchemaNode;
    enum?: (string | number | boolean | null)[];
    const?: string | number | boolean | null;
    description?: string;
    title?: string;
    default?: unknown;
    examples?: unknown;
  }
  export interface ToolRunContext {
    readonly callId: string;
    readonly name: string;
    readonly arguments: unknown;
    readonly signal: AbortSignal;
    readonly agent?: { cwd?: string; meta?: { cwd?: string } };
  }
  export interface ToolDefinition extends ToolSchema {
    readonly output: {
      readonly schema: JsonSchemaNode;
      render(args: unknown, value: unknown): ContentBlock[];
    };
    execute(args: unknown, exec: ToolRunContext): Promise<unknown>;
    timeoutMs?: number;
  }
  export class ToolsService {
    /** Synchronous disposer; duplicate names and the reserved `run_code` throw. */
    register(tool: ToolDefinition): () => void;
  }
}

declare module "@deepseek-ai/dsh-skill" {
  export const BUNDLED_SKILL_RANK: 600;
  export type SkillSource = "project-dsh" | "project-agents" | "runtime" | "user-dsh" | "user-agents" | "custom" | "bundled" | (string & {});
  export interface SkillInvocationPolicy {
    readonly modelInvocable: boolean;
    readonly userInvocable: boolean;
  }
  export interface SkillCandidate {
    readonly path?: string;
    readonly name: string;
    readonly description: string;
    readonly whenToUse?: string;
    readonly invocation: SkillInvocationPolicy;
    readonly source: SkillSource;
    readonly provider: string;
    readonly resourceBase?: { readonly kind: "directory"; readonly path: string };
    readonly rank: number;
    readonly locator: unknown;
    readonly metadata?: Readonly<Record<string, unknown>>;
  }
  export interface SkillDefinition extends Omit<SkillCandidate, "rank" | "locator"> {
    readonly content: string;
  }
  export interface SkillProvider {
    readonly name: string;
    readonly list(options: { cwd?: string; signal?: AbortSignal }): Promise<readonly SkillCandidate[] | { candidates: readonly SkillCandidate[]; complete: boolean }>;
    readonly get(candidate: SkillCandidate, options: { cwd?: string; signal?: AbortSignal }): Promise<SkillDefinition | undefined>;
  }
  export interface SkillProviderControl {
    readonly signal: AbortSignal;
    readonly invalidate: () => void;
  }
  export class SkillRegistry {
    /** Must be called synchronously inside `apply()`; returns the Cordis disposer. */
    registerProvider(create: (control: SkillProviderControl) => SkillProvider): () => void;
  }
}

declare module "@deepseek-ai/dsh-client-connection" {
  export type ConnectionFetchMethod = "GET" | "HEAD" | "POST";
  export type ConnectionRequestBodyMode = "buffered" | "streaming";
  export interface ConnectionFetchRoute {
    /** Exact absolute path below `/api` (segments match ^[A-Za-z0-9_$.-]+$). */
    readonly path: string;
    readonly methods: readonly ConnectionFetchMethod[];
    readonly requestBody: ConnectionRequestBodyMode;
    /** Only owner Peers reach an exact route; the shared handler answers 403 for everyone else. */
    readonly fetch: (request: Request) => Promise<Response>;
  }
  export interface HostConnectionFetch {
    register(route: ConnectionFetchRoute): () => Promise<void>;
  }
  export interface HostConnectionHandle {
    readonly fetch: HostConnectionFetch;
  }
}
