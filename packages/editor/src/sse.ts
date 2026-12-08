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

/** Parse complete frames from `buffer`; returns frames + the remaining partial buffer. */
export function parseSseFrames(buffer: string): { frames: SseFrame[]; rest: string } {
  const frames: SseFrame[] = [];
  let rest = buffer;
  for (;;) {
    const sep = rest.indexOf("\n\n");
    const sepCrlf = rest.indexOf("\r\n\r\n");
    const cut = sep === -1 ? sepCrlf : sepCrlf === -1 ? sep : Math.min(sep, sepCrlf);
    if (cut === -1) break;
    const raw = rest.slice(0, cut);
    const crlf = rest.slice(cut, cut + 4) === "\r\n\r\n";
    rest = rest.slice(cut + (crlf ? 4 : 2));
    const frame: SseFrame = { event: "message", data: "" };
    const data: string[] = [];
    let hasData = false;
    for (const line of raw.split(/\r?\n/)) {
      if (line === "" || line.startsWith(":")) continue;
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
    if (hasData || frame.event !== "message") {
      frame.data = data.join("\n");
      frames.push(frame);
    }
  }
  return { frames, rest };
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
        let buffer = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const { frames, rest } = parseSseFrames(buffer);
          buffer = rest;
          for (const frame of frames) {
            if (frame.id) lastEventId = frame.id;
            options.onFrame(frame);
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) {
          const { frames } = parseSseFrames(`${buffer}\n\n`);
          for (const frame of frames) {
            if (frame.id) lastEventId = frame.id;
            options.onFrame(frame);
          }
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
