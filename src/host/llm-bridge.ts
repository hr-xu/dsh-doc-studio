/**
 * Cmd+K model bridge: reuse the DSH host model through `ctx.llm.stream` (single turn, no agent
 * loop, no Session log) and fall back to a BYOK OpenAI-compatible endpoint.
 * Signatures follow docs/STEP0-HOST-CONTRACT.md §4 (upstream deepseek-harness @ 841f76d).
 */
import type { Context } from "@deepseek-ai/cordis";
import type { GenerateOptions, LlmRuntime, StreamChunk } from "@deepseek-ai/dsh-llm";
import {
  type ByokConfig,
  type InlineLLMClient,
  type InlineLLMRequest,
  buildInlineEditMessages,
  createByokClient,
  isByokConfigured,
  redactSecrets,
  resolveByokApiKey,
  ReplacementTagStreamParser,
  type InlineEditPromptInput,
} from "@dsh-doc-studio/core";

export interface InlineEditSettings {
  provider?: string;
  model?: string;
}

export interface LlmBridgeConfig {
  /** Preferred low-latency model for Cmd+K. */
  inlineEdit?: InlineEditSettings;
  /** Optional BYOK fallback (`apiKey` may come from DSH_SECRET_DOC_STUDIO_API_KEY / DSH_DOC_STUDIO_API_KEY). */
  byok?: Partial<ByokConfig>;
}

export interface ResolvedBackend {
  backend: "dsh" | "byok";
  model: string;
  provider?: string;
  /** How this route was chosen. */
  source: BackendSource;
}

export type BackendSource = "request" | "config" | "agent-default" | "first-provider" | "byok";

/** One selectable model row for the Cmd+K picker. */
export interface InlineModelOption {
  provider: string;
  providerName: string;
  model: string;
  modelName: string;
  description?: string;
  badge?: string | null;
  /** `provider/model`, the value the picker sends back as `provider`/`model`. */
  label: string;
}

export interface InlineModelCatalog {
  ok: true;
  /** What a request without an explicit model resolves to; null when nothing is usable. */
  default: { provider?: string; model: string; backend: "dsh" | "byok"; source: BackendSource; label: string } | null;
  models: InlineModelOption[];
  /** Present only when the plugin has a BYOK endpoint configured. */
  byok?: { model: string };
  /** Providers whose catalog could not be listed; they are skipped, never guessed. */
  unavailable: Array<{ provider: string; error: string }>;
}

/**
 * Read-only model list for the picker. `local-*` / `local-acp-*` routes are skipped; a failing
 * provider listing is reported under `unavailable` and does not block the others. Only
 * text-capable models are offered (a provider that declares modalities but not `text` is skipped).
 */
export async function listInlineModels(ctx: Context, config: LlmBridgeConfig): Promise<InlineModelCatalog> {
  const llm = ctx.get<LlmRuntime>("llm");
  const providers = llm?.listProviders() ?? [];
  const available = new Set(providers.map(p => p.id));
  const catalogs = await Promise.all(providers.filter(p => isUsableProvider(p.id, available)).map(async provider => {
    try {
      if (!llm?.listModels) throw new Error("no catalog");
      const listed = await llm.listModels(provider.id);
      const models: InlineModelOption[] = listed.filter(m => !m.inputModalities || m.inputModalities.includes("text")).map(m => ({
        provider: provider.id, providerName: provider.name, model: m.id, modelName: m.name,
        ...(m.description ? { description: m.description } : {}),
        ...(typeof m.badge?.text === "string" ? { badge: m.badge.text } : {}),
        label: `${provider.id}/${m.id}`,
      }));
      return { models };
    } catch {
      return { models: [], unavailable: { provider: provider.id, error: "模型列表暂时不可用" } };
    }
  }));
  const models = catalogs.flatMap(c => c.models);
  const unavailable = catalogs.flatMap(c => c.unavailable ? [c.unavailable] : []);
  const def = await (async (): Promise<InlineModelCatalog["default"]> => {
    try {
      const resolved = await resolveInlineBackend(ctx, config, {});
      return {
        provider: resolved.provider,
        model: resolved.model,
        backend: resolved.backend,
        source: resolved.source,
        label: resolved.provider ? `${resolved.provider}/${resolved.model}` : resolved.model,
      };
    } catch {
      return null;
    }
  })();
  return {
    ok: true,
    default: def,
    models,
    ...(isByokConfigured(config) ? { byok: { model: config.byok!.model } } : {}),
    unavailable,
  };
}

export interface InlineEditRequest extends InlineEditPromptInput {
  provider?: string;
  model?: string;
}

export interface ResolvedInlineClient extends ResolvedBackend {
  client: InlineLLMClient;
}

export class LlmBridgeError extends Error {
  constructor(message: string, readonly code = "LLM_UNAVAILABLE", readonly status = 503) {
    super(message);
    this.name = "LlmBridgeError";
  }
}

/** Routes DSH must never pick for an interactive single turn (local CLI agents are slow / not plain streams). */
const SKIPPED_PROVIDER = /^(local|local-acp)-/;

export function isUsableProvider(id: string, available: ReadonlySet<string>): boolean {
  return !SKIPPED_PROVIDER.test(id) && available.has(id);
}

/**
 * Pick the backend in this order: request → plugin config → agent default → first usable provider,
 * then BYOK when the host offers no usable model (or BYOK is the only thing configured).
 */
export async function resolveInlineBackend(ctx: Context, config: LlmBridgeConfig, request: InlineEditSettings): Promise<ResolvedBackend> {
  const llm = ctx.get<LlmRuntime>("llm");
  const providers = llm?.listProviders() ?? [];
  const available = new Set(providers.map((p) => p.id));
  const candidates: Array<{ provider: string; model: string; source: BackendSource }> = [];
  if (request.provider && request.model) candidates.push({ provider: request.provider, model: request.model, source: "request" });
  if (config.inlineEdit?.provider && config.inlineEdit.model) candidates.push({ provider: config.inlineEdit.provider, model: config.inlineEdit.model, source: "config" });
  const ctxDefault = ctx.get<{ currentSelection(): { provider: string; model: string } }>("agentDefaultModel")?.currentSelection();
  if (ctxDefault) candidates.push({ ...ctxDefault, source: "agent-default" });
  // An explicitly requested model is a hard requirement: never swap it silently.
  const explicit = candidates.find((c) => c.source === "request");
  if (explicit) {
    if (!llm || !isUsableProvider(explicit.provider, available)) {
      throw new LlmBridgeError(
        `the selected model ${explicit.provider}/${explicit.model} is not available in this host`,
        "MODEL_UNAVAILABLE",
        400,
      );
    }
    return { backend: "dsh", provider: explicit.provider, model: explicit.model, source: "request" };
  }
  const usable = candidates.find((c) => isUsableProvider(c.provider, available));
  if (usable && llm) return { backend: "dsh", provider: usable.provider, model: usable.model, source: usable.source };
  // Query catalogs only when neither a configured route nor the host default applies.
  for (const provider of providers) {
    if (!llm?.listModels || !isUsableProvider(provider.id, available)) continue;
    const listed = await llm.listModels(provider.id).catch(() => []);
    const first = listed.find(m => !m.inputModalities || m.inputModalities.includes("text"));
    if (first) return { backend: "dsh", provider: provider.id, model: first.id, source: "first-provider" };
  }
  if (isByokConfigured(config)) return { backend: "byok", model: config.byok!.model, source: "byok" };
  if (candidates.length > 0) {
    throw new LlmBridgeError(`no usable model route: ${candidates.map((c) => `${c.provider}/${c.model}`).join(", ")}`, "NO_USABLE_MODEL");
  }
  throw new LlmBridgeError("no model available: configure a DSH model or BYOK (baseURL + model + apiKey)", "NO_MODEL");
}

/** Pick the lowest reasoning effort the model supports ('off' preferred) so Cmd+K stays snappy. */
export async function resolveFastReasoningEffort(
  llm: Pick<LlmRuntime, "resolveModelInfo">,
  provider: string,
  model: string,
): Promise<string | undefined> {
  if (!llm.resolveModelInfo) return undefined;
  const info = await llm.resolveModelInfo(provider, model).catch(() => undefined);
  const efforts = info?.reasoning?.efforts ?? [];
  if (efforts.length === 0) return undefined;
  return efforts.some((entry) => entry.id === "off") ? "off" : efforts[0]?.id;
}

/** Build the streaming client for one Cmd+K request. */
export async function createInlineClient(ctx: Context, config: LlmBridgeConfig, request: InlineEditSettings): Promise<ResolvedInlineClient> {
  const backend = await resolveInlineBackend(ctx, config, request);
  if (backend.backend === "byok") {
    const byok = config.byok as ByokConfig;
    const apiKey = resolveByokApiKey(config);
    return { ...backend, client: createByokClient({ baseURL: byok.baseURL, model: byok.model, apiKey }) };
  }
  const llm = ctx.get<LlmRuntime>("llm");
  if (!llm) throw new LlmBridgeError("ctx.llm is unavailable", "LLM_UNAVAILABLE");
  const reasoningEffort = await resolveFastReasoningEffort(llm, backend.provider!, backend.model);
  return { ...backend, client: dshStreamClient(llm, backend.provider!, backend.model, { reasoningEffort }) };
}

type LlmRuntimeLike = Pick<import("@deepseek-ai/dsh-llm").LlmRuntime, "stream">;

/** Single-turn `ctx.llm.stream` with one retry before the first token. */
export function dshStreamClient(
  llm: LlmRuntimeLike,
  provider: string,
  model: string,
  options: { retryDelayMs?: number; reasoningEffort?: string } = {},
): InlineLLMClient {
  return async function* dshStream(req: InlineLLMRequest): AsyncIterable<string> {
    let produced = false;
    for (let attempt = 0; ; attempt++) {
      try {
        const streamOptions: GenerateOptions = toGenerateOptions(provider, model, req, options.reasoningEffort);
        for await (const chunk of llm.stream(streamOptions) as AsyncIterable<StreamChunk>) {
          if (chunk.type === "reasoning-delta") {
            req.onThinking?.();
          } else if (chunk.type === "text-delta" && chunk.text) {
            produced = true;
            yield chunk.text;
          } else if (chunk.type === "finish" && chunk.reason?.kind === "error") {
            const failure = chunk.reason.failure;
            throw Object.assign(new Error(failure?.message ?? "model stream failed"), { code: failure?.code });
          }
        }
        return;
      } catch (error) {
        if (produced || req.signal.aborted || attempt >= 1 || !isTransient(error)) throw error;
        await abortableDelay(options.retryDelayMs ?? 250, req.signal);
      }
    }
  };
}

/**
 * Translate the host-agnostic request into the DSH `GenerateOptions` wire shape.
 * Upstream `RequestMessage.content` is an array of content blocks (`{ type: 'text', text }`),
 * never a plain string — adapters call `content.some(...)`, so a string fails with
 * "content.some is not a function". System prompts go through the one-shot `system` slot.
 */
export function toGenerateOptions(
  provider: string,
  model: string,
  req: InlineLLMRequest,
  reasoningEffort?: string,
): GenerateOptions {
  const system = req.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
  const messages = req.messages
    .filter((m) => m.role !== "system")
    .map((m) => ({ role: m.role as "user" | "assistant", content: [{ type: "text" as const, text: m.content }] }));
  return {
    provider,
    model,
    messages,
    ...(system ? { system } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    signal: req.signal,
    purpose: "inline-edit",
  };
}

/** Transient failures worth one silent retry: network errors and 408/429/5xx. */
export function isTransient(error: unknown): boolean {
  if (error instanceof LlmBridgeError) return false;
  const e = error as { status?: number; code?: string; message?: string; name?: string };
  if (e?.status !== undefined && [408, 429].includes(e.status)) return true;
  if (typeof e?.status === "number" && e.status >= 500) return true;
  const code = String(e?.code ?? "");
  if (/ECONN|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|UND_ERR|FETCH|TIMEOUT/i.test(code)) return true;
  return /fetch failed|network|socket|timed? ?out|ECONN/i.test(String(e?.message ?? ""));
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface InlineEditFrameMeta {
  backend: "dsh" | "byok";
  model: string;
  provider?: string;
  /** How the route was chosen (`request` = the user picked it explicitly). */
  source?: BackendSource;
}

/** Serve one Cmd+K request as an SSE response: meta → delta* → done | error. */
export async function streamInlineEdit(resolved: ResolvedInlineClient, request: InlineEditRequest, signal: AbortSignal): Promise<Response> {
  const encoder = new TextEncoder();
  let cancelled = signal.aborted;
  const emit = (controller: ReadableStreamDefaultController<Uint8Array>, event: string, data: unknown) => {
    if (cancelled) return;
    controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
  };
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      emit(controller, "meta", { backend: resolved.backend, model: resolved.model, provider: resolved.provider, source: resolved.source } satisfies InlineEditFrameMeta);
      const parser = request.mode === "edit" ? new ReplacementTagStreamParser() : undefined;
      let fullText = "";
      let emittedThinking = false;
      try {
        const client = resolved.client({
          messages: buildInlineEditMessages(request),
          signal,
          onThinking: () => {
            if (!emittedThinking && fullText.length === 0) {
              emittedThinking = true;
              emit(controller, "thinking", {});
            }
          },
        });
        for await (const delta of client) {
          const text = parser ? parser.push(delta) : delta;
          if (text) {
            fullText += text;
            emit(controller, "delta", { text });
          }
        }
        if (parser) {
          const tail = parser.finish();
          if (tail) {
            fullText += tail;
            emit(controller, "delta", { text: tail });
          }
        }
        emit(controller, "done", { fullText, backend: resolved.backend, model: resolved.model });
      } catch (error) {
        const aborted = signal.aborted || (error as Error)?.name === "AbortError";
        // The terminal frame is written even after cancellation: a still-connected reader learns why.
        try {
          controller.enqueue(encoder.encode(`event: error\ndata: ${JSON.stringify({
            code: aborted ? "ABORTED" : "LLM_ERROR",
            message: redactSecrets(String((error as Error)?.message ?? error), []),
          })}\n\n`));
        } catch {
          // reader gone
        }
      } finally {
        try {
          controller.close();
        } catch {
          // already cancelled by the client
        }
      }
    },
    cancel: () => {
      cancelled = true;
    },
  });
  signal.addEventListener("abort", () => {
    cancelled = true;
  }, { once: true });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform" },
  });
}
