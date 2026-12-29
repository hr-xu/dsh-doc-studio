/**
 * Standalone localhost HTTP server for Doc Studio (no DeepSeek Harness required).
 *
 * - Reuses 100% of `src/host/routes.ts` (all 47 REST/SSE/LaTeX/History/Asset endpoints),
 *   `CommentService`, `DocSyncEngine`, `TexRuntime`, and BYOK Cmd+K inline editing.
 * - Binds strictly to `127.0.0.1`, validates `Host` / `Origin`, and uses an `HttpOnly;
 *   SameSite=Strict` cookie bootstrapped from `/auth?token=<random-hex>` (or Bearer header)
 *   so browser images, PDFs, SSE streams, and POST routes are protected against CSRF and
 *   DNS rebinding without leaking the secret token in the visible address bar.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context } from "@deepseek-ai/cordis";
import {
  API_PREFIX,
  CommentService,
  CORE_VERSION,
  DocSyncEngine,
  isByokConfigured,
  resolveWorkdir,
  type ByokConfig,
} from "@dsh-doc-studio/core";
import { buildRoutes, readJsonBodyLimited, statusOf, type Route } from "../host/routes.js";
import { createTexRuntime } from "../host/tex-routes.js";
import { createInlineClient, listInlineModels, streamInlineEdit, type LlmBridgeConfig } from "../host/llm-bridge.js";

const COOKIE_NAME = "ds_studio_session";

const STATIC_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const STATIC_ALLOWED = new Set(["index.html", "app.js", "app.css", "favicon.svg"]);

export interface StandaloneServerOptions {
  /** Default workspace directory (resolved to realpath). */
  workdir?: string;
  /** Port on 127.0.0.1; defaults to 0 (OS-assigned free port). */
  port?: number;
  /** Directory containing built `index.html`, `app.js`, `app.css`. */
  webDir?: string;
  /** Optional shared CommentService (e.g. owned by the MCP server in the same process). */
  service?: CommentService;
  /** SSE rotation period in ms; defaults to 30000 in standalone mode. */
  eventsRotationMs?: number;
  /** Optional BYOK config for Cmd+K; falls back to DOC_STUDIO_* / OPENAI_* environment variables. */
  byok?: Partial<ByokConfig>;
  /** Override random session token (for tests). */
  token?: string;
  /** Diagnostics sink (stderr only when running inside stdio MCP). */
  log?: (message: string) => void;
}

export interface StandaloneServerHandle {
  port: number;
  origin: string;
  token: string;
  workdir: string;
  service: CommentService;
  /** Build a tokenized `/auth` bootstrap URL that sets the HttpOnly cookie and redirects cleanly. */
  authUrl(params?: { file?: string; workdir?: string }): string;
  close(): Promise<void>;
}

/** Resolve default `dist/web` directory regardless of whether running from `src/` or bundled `dist/standalone/`. */
export function defaultWebDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // Bundled at `<repo>/dist/standalone/index.js` → `../web`
  // Unbundled at `<repo>/src/standalone/server.ts` → `../../dist/web`
  const fromDist = resolve(here, "../web");
  const fromSrc = resolve(here, "../../dist/web");
  return here.endsWith(`${join("dist", "standalone")}`) ? fromDist : fromSrc;
}

function resolveEnvByok(explicit?: Partial<ByokConfig>): Partial<ByokConfig> | undefined {
  const baseURL = explicit?.baseURL ?? process.env.DOC_STUDIO_BASE_URL ?? process.env.OPENAI_BASE_URL;
  const model = explicit?.model ?? process.env.DOC_STUDIO_MODEL;
  const apiKey =
    explicit?.apiKey ??
    process.env.DOC_STUDIO_API_KEY ??
    process.env.DSH_SECRET_DOC_STUDIO_API_KEY ??
    process.env.DSH_DOC_STUDIO_API_KEY ??
    process.env.OPENAI_API_KEY;
  if (!baseURL && !model && !apiKey) return undefined;
  return {
    ...(baseURL ? { baseURL } : {}),
    ...(model ? { model } : {}),
    ...(apiKey ? { apiKey } : {}),
  };
}

function tokensEqual(expected: string, candidate: string | null | undefined): boolean {
  if (!candidate) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(candidate, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out.set(key, val);
  }
  return out;
}

function isAllowedLocalHost(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return false;
  const normalized = hostHeader.trim().toLowerCase();
  return (
    normalized === `127.0.0.1:${port}` ||
    normalized === `localhost:${port}` ||
    normalized === `[::1]:${port}`
  );
}

function isAllowedLocalOrigin(originHeader: string | undefined, port: number): boolean {
  if (!originHeader) return true; // non-CORS same-origin or direct clients may omit Origin
  const normalized = originHeader.trim().toLowerCase();
  return (
    normalized === `http://127.0.0.1:${port}` ||
    normalized === `http://localhost:${port}` ||
    normalized === `http://[::1]:${port}`
  );
}

function isAuthorizedRequest(req: IncomingMessage, token: string): boolean {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
    if (tokensEqual(token, auth.slice(7).trim())) return true;
  }
  const cookies = parseCookies(req.headers.cookie);
  return tokensEqual(token, cookies.get(COOKIE_NAME));
}

async function readNodeRequestBody(req: IncomingMessage, maxBytes?: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.length;
    if (typeof maxBytes === "number" && total > maxBytes) {
      throw Object.assign(new Error("request body exceeds size limit"), { status: 413, code: "PAYLOAD_TOO_LARGE" });
    }
    chunks.push(buf);
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
}

async function sendWebResponse(res: ServerResponse, webRes: Response, ac: AbortController): Promise<void> {
  if (res.writableEnded || res.destroyed) return;
  const headers: Record<string, string | string[]> = {};
  webRes.headers.forEach((value, key) => {
    headers[key] = value;
  });
  const isSse = (webRes.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream");
  if (isSse) {
    headers["cache-control"] = headers["cache-control"] ?? "no-cache";
    headers["x-accel-buffering"] = "no";
  }
  res.writeHead(webRes.status, headers);

  if (!webRes.body) {
    res.end();
    return;
  }

  const reader = webRes.body.getReader();
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  ac.signal.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      if (res.writableEnded || res.destroyed || ac.signal.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        if (!res.write(value)) {
          await new Promise<void>((resolveWrite) => {
            const finish = () => {
              res.off("drain", finish);
              res.off("close", finish);
              resolveWrite();
            };
            res.once("drain", finish);
            res.once("close", finish);
          });
        }
      }
    }
  } catch {
    // client disconnected mid-stream
  } finally {
    ac.signal.removeEventListener("abort", onAbort);
    await reader.cancel().catch(() => {});
    if (!res.writableEnded && !res.destroyed) res.end();
  }
}

const UNAUTHORIZED_HTML = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>Doc Studio — 需要本地会话链接</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;max-width:520px;margin:14vh auto;padding:0 24px;color:#1f2328;line-height:1.65;}
h1{font-size:18px;font-weight:600;margin-bottom:8px;}p{color:#57606a;font-size:14px;}code{background:#f3f4f6;padding:2px 6px;border-radius:4px;font-size:13px;}</style>
</head>
<body>
<h1>Doc Studio 本地会话校验未通过</h1>
<p>为保护本机文件不被其他网页访问，请从终端输出或 AI 提供的完整 <code>/auth?token=...</code> 链接打开本页面。</p>
</body></html>`;

export async function startStandaloneServer(options: StandaloneServerOptions = {}): Promise<StandaloneServerHandle> {
  const workdir = await resolveWorkdir(options.workdir ?? process.cwd());
  const webDir = options.webDir ?? defaultWebDir();
  const token = options.token ?? randomBytes(32).toString("hex");

  const ownsService = !options.service;
  const service = options.service ?? new CommentService({ defaultWorkdir: workdir });
  let sync: DocSyncEngine | null = null;
  if (ownsService) {
    sync = new DocSyncEngine();
    service.attachSync(sync);
  }
  const tex = createTexRuntime();

  const byok = resolveEnvByok(options.byok);
  const bridgeConfig: LlmBridgeConfig = byok ? { byok } : {};
  const nullCtx = { get: () => undefined } as unknown as Context;

  const routes = buildRoutes(service, {
    eventsRotationMs: options.eventsRotationMs ?? 30_000,
    inlineEdit: async (request, signal) => streamInlineEdit(await createInlineClient(nullCtx, bridgeConfig, request), request, signal),
    inlineModels: () => listInlineModels(nullCtx, bridgeConfig),
    tex,
  });
  const routeMap = new Map<string, Route>();
  for (const r of routes) routeMap.set(`${r.method} ${r.path}`, r);

  const activeAborts = new Set<AbortController>();
  let boundPort = options.port ?? 0;

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    if (!isAllowedLocalHost(req.headers.host, boundPort)) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      res.end("forbidden host");
      return;
    }

    const origin = `http://127.0.0.1:${boundPort}`;
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? "/", origin);
    } catch {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end("bad url");
      return;
    }

    const pathname = parsedUrl.pathname;

    // 1. Bootstrap endpoint: validates token once, sets HttpOnly SameSite=Strict cookie, redirects to clean URL.
    if (method === "GET" && pathname === "/auth") {
      const candidate = parsedUrl.searchParams.get("token");
      if (!tokensEqual(token, candidate)) {
        res.writeHead(403, { "content-type": "text/html; charset=utf-8", "x-content-type-options": "nosniff" });
        res.end(UNAUTHORIZED_HTML);
        return;
      }
      const nextParams = new URLSearchParams();
      const fileParam = parsedUrl.searchParams.get("file");
      const workdirParam = parsedUrl.searchParams.get("workdir");
      if (fileParam) nextParams.set("file", fileParam);
      if (workdirParam) nextParams.set("workdir", workdirParam);
      const qs = nextParams.toString();
      res.writeHead(302, {
        location: qs ? `/?${qs}` : "/",
        "set-cookie": `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/`,
        "cache-control": "no-store",
      });
      res.end();
      return;
    }

    // 2. Standalone metadata endpoint (authenticated).
    if (method === "GET" && pathname === `${API_PREFIX}/standalone/info`) {
      if (!isAuthorizedRequest(req, token)) {
        res.writeHead(401, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: { code: "UNAUTHORIZED", message: "missing or invalid session token" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(
        JSON.stringify({
          ok: true,
          workdir,
          version: CORE_VERSION,
          byokConfigured: Boolean(byok && isByokConfigured({ byok })),
        }),
      );
      return;
    }

    // 3. All `/api/doc-studio/*` routes (exact match, authenticated, same-origin POST guard).
    if (pathname.startsWith(`${API_PREFIX}/`)) {
      if (!isAuthorizedRequest(req, token)) {
        res.writeHead(401, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: { code: "UNAUTHORIZED", message: "missing or invalid session token" } }));
        return;
      }
      if (method === "POST" && !isAllowedLocalOrigin(req.headers.origin, boundPort)) {
        res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: { code: "FORBIDDEN_ORIGIN", message: "cross-origin POST blocked" } }));
        return;
      }

      const route = routeMap.get(`${method} ${pathname}`);
      if (!route) {
        res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: { code: "NOT_FOUND", message: `route not found: ${method} ${pathname}` } }));
        return;
      }

      const ac = new AbortController();
      activeAborts.add(ac);
      const onClose = () => ac.abort();
      res.once("close", onClose);
      try {
        let bodyBuf: Buffer | undefined;
        if (method === "POST") {
          const declaredLen = Number(req.headers["content-length"] ?? "");
          if (typeof route.maxBodyBytes === "number" && Number.isFinite(declaredLen) && declaredLen > route.maxBodyBytes) {
            res.writeHead(413, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: false, error: { code: "PAYLOAD_TOO_LARGE", message: "request body exceeds size limit" } }));
            return;
          }
          bodyBuf = await readNodeRequestBody(req, route.maxBodyBytes);
        }

        const reqHeaders = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === "string") reqHeaders.set(k, v);
          else if (Array.isArray(v)) reqHeaders.set(k, v.join(", "));
        }
        const webReq = new Request(parsedUrl.toString(), {
          method,
          headers: reqHeaders,
          ...(bodyBuf !== undefined ? { body: new Uint8Array(bodyBuf) } : {}),
          signal: ac.signal,
        });

        let webRes: Response;
        if (route.respond) {
          try {
            const body = method === "POST" ? await readJsonBodyLimited(webReq, route.maxBodyBytes) : {};
            webRes = await route.respond({ query: parsedUrl.searchParams, body }, webReq);
          } catch (error) {
            if (error instanceof SyntaxError) {
              webRes = Response.json({ ok: false, error: { code: "BAD_JSON", message: "request body is not valid JSON" } }, { status: 400 });
            } else {
              const { status, message, code, details } = statusOf(error);
              webRes = Response.json({ ok: false, error: { code, message, ...(details ? { details } : {}) } }, { status });
            }
          }
        } else {
          try {
            if (!route.handler) throw new Error("route has no handler");
            const body = method === "POST" ? await readJsonBodyLimited(webReq, route.maxBodyBytes) : {};
            const value = await route.handler({ query: parsedUrl.searchParams, body });
            webRes = Response.json({
              ok: true,
              ...((typeof value === "object" && value !== null ? value : { value }) as Record<string, unknown>),
            });
          } catch (error) {
            if (error instanceof SyntaxError) {
              webRes = Response.json({ ok: false, error: { code: "BAD_JSON", message: "request body is not valid JSON" } }, { status: 400 });
            } else {
              const { status, message, code, details } = statusOf(error);
              webRes = Response.json({ ok: false, error: { code, message, ...(details ? { details } : {}) } }, { status });
            }
          }
        }

        await sendWebResponse(res, webRes, ac);
      } catch (error) {
        if (!res.writableEnded && !res.destroyed) {
          const { status, message, code } = statusOf(error);
          res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: { code, message } }));
        }
      } finally {
        res.off("close", onClose);
        activeAborts.delete(ac);
      }
      return;
    }

    // 4. Static frontend assets (authenticated).
    if (method === "GET" || method === "HEAD") {
      if (!isAuthorizedRequest(req, token)) {
        res.writeHead(401, { "content-type": "text/html; charset=utf-8", "x-content-type-options": "nosniff" });
        res.end(method === "HEAD" ? undefined : UNAUTHORIZED_HTML);
        return;
      }
      const assetName = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      if (!STATIC_ALLOWED.has(assetName)) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("not found");
        return;
      }
      try {
        const content = await readFile(join(webDir, assetName));
        const mime = STATIC_MIME[extname(assetName).toLowerCase()] ?? "application/octet-stream";
        res.writeHead(200, {
          "content-type": mime,
          "cache-control": "no-cache",
          "x-content-type-options": "nosniff",
        });
        res.end(method === "HEAD" ? undefined : content);
      } catch {
        res.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
        res.end(`Doc Studio web bundle not found at ${webDir}. Run \`pnpm build:web\`.`);
      }
      return;
    }

    res.writeHead(405, { "content-type": "text/plain; charset=utf-8" });
    res.end("method not allowed");
  };

  const server: Server = createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      options.log?.(`request error: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        res.end("internal error");
      }
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(boundPort, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo;
  boundPort = addr.port;
  const origin = `http://127.0.0.1:${boundPort}`;

  let closed = false;
  return {
    port: boundPort,
    origin,
    token,
    workdir,
    service,
    authUrl(params = {}) {
      const qs = new URLSearchParams({ token });
      if (params.workdir && params.workdir !== workdir) qs.set("workdir", params.workdir);
      if (params.file) qs.set("file", params.file);
      return `${origin}/auth?${qs.toString()}`;
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const ac of activeAborts) ac.abort();
      activeAborts.clear();
      tex.dispose();
      if (ownsService) {
        service.watchlist.dispose();
        sync?.dispose();
      }
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections?.();
      });
    },
  };
}
