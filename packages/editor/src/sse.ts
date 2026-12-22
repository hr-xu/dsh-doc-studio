/**
 * Minimal fetch-based SSE client for `api/doc-studio/events`:
 *  - incremental frame parsing (`id:` / `event:` / `data:`, multi-line data),
 *  - the Host rotates the stream every 6s with `event: rotate` — reconnect
 *    150ms later carrying `lastEventId`, invisibly,
 *  - network errors back off exponentially, `AbortSignal` stops cleanly.
 * Never uses `EventSource` (custom schemes such as `dsh-app://` and header /
 *    reconnect control are unreliable there).
 */
export interface SseFrame {
  id?: string;
  event: string;
  data: string;
}

function decodeSseFrame(raw: string): SseFrame | null {
  const frame: SseFrame = { event: "message", data: "" };
  const data: string[] = [];
  let hasData = false;
  let lineStart = 0;
  const len = raw.length;
  while (lineStart <= len) {
    let lineEnd = raw.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = len;
    const cleanEnd = lineEnd > lineStart && raw.charCodeAt(lineEnd - 1) === 13 /* \r */ ? lineEnd - 1 : lineEnd;
    if (cleanEnd > lineStart && raw.charCodeAt(lineStart) !== 58 /* : */) {
      const line = raw.slice(lineStart, cleanEnd);
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") frame.event = value;
      else if (field === "id") frame.id = value;
      else if (field === "data") {
        data.push(value);
        hasData = true;
      }
    }
    if (lineEnd === len) break;
    lineStart = lineEnd + 1;
  }
  if (!hasData && frame.event === "message") return null;
  frame.data = data.join("\n");
  return frame;
}

/** Single-pass O(N) search for the next `\n\n` or `\r\n\r\n` frame delimiter. */
function findFrameSeparator(text: string, fromIndex: number): { index: number; sepLen: number } | null {
  const len = text.length;
  let pos = fromIndex;
  while (pos < len) {
    const nl = text.indexOf("\n", pos);
    if (nl === -1) return null;
    if (nl + 1 < len) {
      const next = text.charCodeAt(nl + 1);
      if (next === 10 /* \n */) {
        return { index: nl, sepLen: 2 };
      }
      if (next === 13 /* \r */ && nl > fromIndex && text.charCodeAt(nl - 1) === 13 && nl + 2 < len && text.charCodeAt(nl + 2) === 10) {
        return { index: nl - 1, sepLen: 4 };
      }
    }
    pos = nl + 1;
  }
  return null;
}

/**
 * Incremental O(N) SSE frame parser: remembers how far it has scanned for frame
 * boundaries so multi-megabyte frames arriving in 16 KiB chunks never trigger
 * quadratic re-scans from index 0.
 */
export class SseFrameParser {
  private chunks: string[] = [];
  private totalLen = 0;
  /** Last 3 chars of the previous chunk to catch `\r\n\r\n` or `\n\n` split across chunks. */
  private tail = "";

  push(chunk: string): SseFrame[] {
    if (!chunk) return [];
    const probe = this.tail + chunk;
    const boundary = findFrameSeparator(probe, 0);
    if (!boundary) {
      this.chunks.push(chunk);
      this.totalLen += chunk.length;
      this.tail = probe.length > 3 ? probe.slice(-3) : probe;
      return [];
    }
    // At least one complete frame boundary exists inside this chunk: materialize once and advance by cursor.
    this.chunks.push(chunk);
    const full = this.chunks.length === 1 ? this.chunks[0]! : this.chunks.join("");
    const firstSearchAt = Math.max(0, this.totalLen - 3);
    const frames: SseFrame[] = [];
    let frameStart = 0;
    let searchAt = firstSearchAt;
    for (;;) {
      const sep = findFrameSeparator(full, searchAt);
      if (!sep) break;
      const frame = decodeSseFrame(full.slice(frameStart, sep.index));
      if (frame) frames.push(frame);
      frameStart = sep.index + sep.sepLen;
      searchAt = frameStart;
    }
    const rest = frameStart < full.length ? full.slice(frameStart) : "";
    this.chunks = rest ? [rest] : [];
    this.totalLen = rest.length;
    this.tail = rest.length > 3 ? rest.slice(-3) : rest;
    return frames;
  }

  flush(): SseFrame[] {
    if (this.totalLen === 0) return [];
    const full = this.chunks.length === 1 ? this.chunks[0]! : this.chunks.join("");
    this.chunks = [];
    this.totalLen = 0;
    this.tail = "";
    if (!full.trim()) return [];
    const frame = decodeSseFrame(full);
    return frame ? [frame] : [];
  }
}

/** Parse complete frames from `buffer`; returns frames + the remaining partial buffer. */
export function parseSseFrames(buffer: string): { frames: SseFrame[]; rest: string } {
  const frames: SseFrame[] = [];
  let start = 0;
  for (;;) {
    const sep = findFrameSeparator(buffer, start);
    if (!sep) break;
    const frame = decodeSseFrame(buffer.slice(start, sep.index));
    if (frame) frames.push(frame);
    start = sep.index + sep.sepLen;
  }
  return { frames, rest: start === 0 ? buffer : buffer.slice(start) };
}

export interface SseSubscribeOptions {
  /** Called per frame; `rotate` is forwarded too (callers may ignore it). */
  onFrame(frame: SseFrame): void;
  /** Stream (re)opened; good place to clear "reconnecting" UI. */
  onOpen?(reconnect: boolean): void;
  /** Called on transport error before backing off. */
  onError?(error: unknown, attempt: number): void;
  signal: AbortSignal;
  /** Base for a relative `url` (defaults to `document.baseURI`). */
  baseURI?: string;
  fetchImpl?: typeof fetch;
  credentials?: RequestCredentials;
  /** Delay after a normal end / `rotate`. */
  rotateDelayMs?: number;
  /** Backoff base and cap for network errors. */
  backoffBaseMs?: number;
  backoffMaxMs?: number;
}

/** Connect loop; resolves when `signal` aborts. */
export async function subscribeSse(url: string, options: SseSubscribeOptions): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const rotateDelay = options.rotateDelayMs ?? 150;
  const backoffBase = options.backoffBaseMs ?? 150;
  const cap = options.backoffMaxMs ?? 10_000;
  const base = options.baseURI ?? (typeof document !== "undefined" ? document.baseURI : "http://localhost/");
  let lastEventId = new URL(url, base).searchParams.get("lastEventId") ?? "";
  let attempt = 0;
  let reconnect = false;

  const sleep = (ms: number) =>
    new Promise<void>((resolve, reject) => {
      if (options.signal.aborted) return reject(new DOMException("Aborted", "AbortError"));
      const t = setTimeout(() => {
        options.signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(t);
        reject(new DOMException("Aborted", "AbortError"));
      };
      options.signal.addEventListener("abort", onAbort, { once: true });
    });

  try {
    while (!options.signal.aborted) {
      let normalEnd = false;
      try {
        const target = new URL(url, base);
        target.searchParams.set("lastEventId", lastEventId);
        const res = await fetchImpl(target.href, {
          credentials: options.credentials ?? "include",
          headers: { accept: "text/event-stream" },
          signal: options.signal,
        });
        if (!res.ok || !res.body) throw new Error(`events HTTP ${res.status}`);
        attempt = 0;
        options.onOpen?.(reconnect);
        reconnect = true;
        normalEnd = true;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        const parser = new SseFrameParser();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          const frames = parser.push(decoder.decode(value, { stream: true }));
          for (const frame of frames) {
            if (frame.id) lastEventId = frame.id;
            options.onFrame(frame);
          }
        }
        const tail = decoder.decode();
        if (tail) {
          for (const frame of parser.push(tail)) {
            if (frame.id) lastEventId = frame.id;
            options.onFrame(frame);
          }
        }
        for (const frame of parser.flush()) {
          if (frame.id) lastEventId = frame.id;
          options.onFrame(frame);
        }
      } catch (error) {
        if (options.signal.aborted) return;
        normalEnd = false;
        options.onError?.(error, attempt + 1);
      }
      if (options.signal.aborted) return;
      if (normalEnd) {
        await sleep(rotateDelay);
      } else {
        const delay = Math.min(cap, backoffBase * 2 ** attempt);
        attempt += 1;
        await sleep(delay);
      }
    }
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return;
    throw error;
  }
}
