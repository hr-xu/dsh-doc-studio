/**
 * Optional BYOK (bring-your-own-key) backend: raw `fetch` + `eventsource-parser` against any
 * OpenAI-compatible `/chat/completions` endpoint (OpenAI, DeepSeek, OpenRouter, Ollama, vLLM…).
 * Runs Host-side only; the API key never reaches the browser or any error message.
 */
import { createParser, type EventSourceMessage } from "eventsource-parser";

export interface InlineLLMRequest {
  messages: { role: "system" | "user"; content: string }[];
  signal: AbortSignal;
  /** Optional heartbeat fired when a reasoning model streams thinking tokens before text output. */
  onThinking?: () => void;
}

/** Unified one-shot streaming client: yields text deltas. */
export type InlineLLMClient = (req: InlineLLMRequest) => AsyncIterable<string>;

export interface ByokOptions {
  baseURL: string;
  apiKey?: string;
  model: string;
  fetchImpl?: typeof fetch;
  /** Extra headers merged after the defaults (e.g. OpenRouter referer). */
  headers?: Record<string, string>;
  timeoutMs?: number;
  temperature?: number;
  maxTokens?: number;
}

export class ByokError extends Error {
  constructor(message: string, readonly status?: number, readonly code = "BYOK") {
    super(message);
    this.name = "ByokError";
  }
}

/** Redact anything that looks like a credential before surfacing an error. */
export function redactSecrets(text: string, secrets: Array<string | undefined>): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length > 0) out = out.split(secret).join("[redacted]");
  }
  return out.replace(/Bearer\s+[A-Za-z0-9._-]+/g, "Bearer [redacted]");
}

export function createByokClient(options: ByokOptions): InlineLLMClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const endpoint = `${options.baseURL.replace(/\/+$/, "")}/chat/completions`;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}),
    ...options.headers,
  };

  return async function* byokStream(req: InlineLLMRequest): AsyncIterable<string> {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      signal: req.signal,
      body: JSON.stringify({
        model: options.model,
        stream: true,
        messages: req.messages,
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
        ...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
      }),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new ByokError(`BYOK endpoint answered ${response.status}: ${redactSecrets(body.slice(0, 300), [options.apiKey]).trim()}`, response.status);
    }
    if (!response.body) throw new ByokError("BYOK endpoint returned no body", response.status);
    let text = "";
    const onEvent = (event: EventSourceMessage): void => {
      if (event.event === "error") throw new ByokError(`BYOK stream error: ${redactSecrets(event.data, [options.apiKey])}`);
      if (event.data === "[DONE]") return;
      let delta: unknown;
      let reasoning: unknown;
      try {
        const json = JSON.parse(event.data) as {
          choices?: Array<{ delta?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown } }>;
        };
        const d = json.choices?.[0]?.delta;
        delta = d?.content;
        reasoning = d?.reasoning_content ?? d?.reasoning;
      } catch {
        return; // keep-alive comments or non-JSON frames
      }
      if (typeof reasoning === "string" && reasoning.length > 0) req.onThinking?.();
      if (typeof delta === "string" && delta.length > 0) text += delta;
    };
    const parser = createParser({ onEvent });
    const decoder = new TextDecoder();
    for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
      req.signal.throwIfAborted();
      parser.feed(decoder.decode(chunk, { stream: true }));
      if (text) {
        yield text;
        text = "";
      }
    }
    parser.feed(decoder.decode() + "\n\n");
    if (text) yield text;
  };
}

export interface ByokConfig {
  baseURL: string;
  model: string;
  apiKey?: string;
}

/** Read the BYOK key from explicit config or the environment; never logged. */
export function resolveByokApiKey(config: { byok?: { apiKey?: string } }, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return config.byok?.apiKey || env.DSH_SECRET_DOC_STUDIO_API_KEY || env.DSH_DOC_STUDIO_API_KEY || undefined;
}

export function isByokConfigured(config: { byok?: Partial<ByokConfig> }, env: NodeJS.ProcessEnv = process.env): config is { byok: ByokConfig } {
  const byok = config.byok;
  return !!(byok && typeof byok.baseURL === "string" && byok.baseURL.length > 0 && typeof byok.model === "string" && byok.model.length > 0 && resolveByokApiKey({ byok }, env));
}
