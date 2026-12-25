/**
 * Same-origin REST + exact Fetch routes under /api/doc-studio.
 *
 * `ctx.connection.fetch.register` matches exact paths only (docs/STEP0-HOST-CONTRACT.md §2.1),
 * so every endpoint is its own route; methods are limited to GET / HEAD / POST.
 */
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { API_PREFIX, type CommentService, PathError, ServiceError } from "@dsh-doc-studio/core";
import type { InlineEditRequest } from "./llm-bridge.js";
import { buildTexRoutes, createTexRuntime, type TexRouteRuntime } from "./tex-routes.js";
import { buildHistoryRoutes, type RevealExecutor } from "./history-routes.js";

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
};
const MAX_ASSET_BYTES = 25 * 1024 * 1024;

async function serveLocalImageAsset(service: CommentService, query: URLSearchParams): Promise<Response> {
  const rawSrc = str(query.get("src"), "src").trim().replace(/^<|>$/g, "");
  const withoutFragment = rawSrc.split(/[?#]/, 1)[0] ?? "";
  let targetText = withoutFragment;
  if (/^file:\/\//i.test(targetText)) {
    try {
      targetText = fileURLToPath(targetText);
    } catch {
      throw new ServiceError("invalid file URL", 400, "BAD_REQUEST");
    }
  } else {
    try {
      targetText = decodeURIComponent(targetText);
    } catch {
      // keep raw path if not valid percent-encoding
    }
  }
  if (targetText.startsWith("~/")) {
    targetText = resolve(homedir(), targetText.slice(2));
  }
  let absPath: string;
  if (isAbsolute(targetText)) {
    absPath = resolve(targetText);
  } else {
    const root = await service.workdir(query.get("workdir") || undefined);
    const relFile = query.get("file") || "";
    const baseDir = relFile ? dirname(resolve(root, relFile)) : root;
    absPath = resolve(baseDir, targetText);
  }
  const ext = extname(absPath).toLowerCase();
  const mime = IMAGE_MIME[ext];
  if (!mime) {
    throw new ServiceError(`unsupported image asset type: ${ext || "(none)"}`, 403, "FORBIDDEN");
  }
  let info;
  try {
    info = await stat(absPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new ServiceError("image asset not found", 404, "NOT_FOUND");
    }
    throw err;
  }
  if (!info.isFile()) throw new ServiceError("image asset is not a file", 404, "NOT_FOUND");
  if (info.size > MAX_ASSET_BYTES) throw new ServiceError("image asset exceeds size limit", 413, "PAYLOAD_TOO_LARGE");
  const bytes = await readFile(absPath);
  return new Response(bytes, {
    status: 200,
    headers: {
      "content-type": mime,
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
      ...(ext === ".svg" ? { "content-security-policy": "sandbox" } : {}),
    },
  });
}

export interface RouteOptions {
  /** SSE rotation period; the production default of 6s keeps DSH Desktop drain locks short. */
  eventsRotationMs?: number;
  /** Cmd+K streaming endpoint: serves one validated request as an SSE response. */
  inlineEdit?: (request: InlineEditRequest, signal: AbortSignal) => Promise<Response>;
  /** Read-only model catalog for the Cmd+K picker. */
  inlineModels?: () => Promise<unknown>;
  /** Shared LaTeX compile + SyncTeX runtime (created automatically when omitted). */
  tex?: TexRouteRuntime;
  /** Optional override for `/file/reveal` OS launcher (primarily for tests). */
  revealExecutor?: RevealExecutor;
}


export interface RouteContext {
  connection: {
    fetch: {
      register(route: { path: string; methods: readonly ("GET" | "HEAD" | "POST")[]; requestBody: "buffered"; fetch: (request: Request) => Promise<Response> }): () => Promise<void>;
    };
  };
  effect(callback: () => () => void, label?: string): () => void;
}

type Handler = (input: { query: URLSearchParams; body: Record<string, unknown> }) => Promise<unknown>;
/** Raw Fetch response (streaming), with the live request for abort handling. */
type Responder = (input: { query: URLSearchParams; body: Record<string, unknown> }, request: Request) => Promise<Response>;

interface Route {
  method: "GET" | "POST";
  path: string;
  handler?: Handler;
  respond?: Responder;
}

const str = (value: string | null, name: string): string => {
  if (value === null || value === "") throw new ServiceError(`missing query parameter: ${name}`, 400, "BAD_REQUEST");
  return value;
};

function enumOr<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

/** The route table; `service` is the same CommentService the tools and the MCP server use. */
export function buildRoutes(service: CommentService, options: RouteOptions = {}): Route[] {
  const rotationMs = options.eventsRotationMs ?? 6000;
  const texRuntime = options.tex ?? createTexRuntime();
  return [
    { method: "GET", path: `${API_PREFIX}/files`, handler: async ({ query }) => {
      const workdir = await service.workdir(query.get("workdir") || undefined);
      return { workdir, files: await service.listFiles(workdir) };
    } },
    { method: "GET", path: `${API_PREFIX}/doc`, handler: async ({ query }) =>
      service.loadDoc(query.get("workdir") || undefined, str(query.get("file"), "file")).then((doc) => ({ ...doc, seq: service.currentSeq() })) },
    { method: "GET", path: `${API_PREFIX}/asset`, respond: ({ query }) => serveLocalImageAsset(service, query) },
    { method: "POST", path: `${API_PREFIX}/sync/watch`, handler: async ({ body }) =>
      service.watchSync(typeof body.workdir === "string" ? body.workdir : undefined, str(typeof body.file === "string" ? body.file : null, "file"), {
        editorDirty: body.editorDirty === true,
        ...(typeof body.localDraftText === "string" ? { localDraftText: body.localDraftText } : {}),
        ...(body.readOnly === true ? { readOnly: true } : {}),
      }) },
    { method: "POST", path: `${API_PREFIX}/sync/resolve`, handler: async ({ body }) => {
      if (typeof body.content !== "string" || typeof body.baselineContent !== "string" || typeof body.remainingChunks !== "number") {
        throw new ServiceError("content, baselineContent and remainingChunks are required", 400, "BAD_REQUEST");
      }
      return service.resolveSync(
        typeof body.workdir === "string" ? body.workdir : undefined,
        str(typeof body.file === "string" ? body.file : null, "file"),
        { content: body.content, baselineContent: body.baselineContent, remainingChunks: body.remainingChunks, ...(typeof body.expectedHash === "string" ? { expectedHash: body.expectedHash } : {}) },
      );
    } },
    { method: "GET", path: `${API_PREFIX}/inline-models`, handler: async () => options.inlineModels?.() ?? { ok: true, default: null, models: [], unavailable: [{ provider: "*", error: "inline models not available" }] } },
    { method: "GET", path: `${API_PREFIX}/events`, respond: ({ query }, request) => service.events(request, query, rotationMs) },
    { method: "POST", path: `${API_PREFIX}/inline-edit`, respond: async ({ body }, request) => {
      if (!options.inlineEdit) throw new ServiceError("inline edit is not available", 503, "INLINE_EDIT_UNAVAILABLE");
      const text = (key: keyof InlineEditRequest): string | undefined => (typeof body[key] === "string" ? (body[key] as string) : undefined);
      const mode = body.mode === "ask" ? "ask" : body.mode === "edit" ? "edit" : undefined;
      const fileKind = body.fileKind === "tex" ? "tex" : body.fileKind === "md" ? "md" : undefined;
      if (!mode || !fileKind) throw new ServiceError("mode (edit|ask) and fileKind (md|tex) are required", 400, "BAD_REQUEST");
      if (!text("instruction") || text("selection") === undefined) throw new ServiceError("instruction and selection are required", 400, "BAD_REQUEST");
      return options.inlineEdit({
        mode,
        fileKind,
        instruction: text("instruction")!,
        selection: text("selection")!,
        prefixContext: text("prefixContext") ?? "",
        suffixContext: text("suffixContext") ?? "",
        ...(text("provider") && text("model") ? { provider: text("provider"), model: text("model") } : {}),
        ...(Array.isArray(body.marks) ? { marks: body.marks.filter(inlineMarkRef) as never } : {}),
      }, request.signal);
    } },
    { method: "POST", path: `${API_PREFIX}/doc/save`, handler: async ({ body }) => {
      const content = typeof body.content === "string" ? body.content : null;
      if (content === null || typeof body.file !== "string") throw new ServiceError("file and content are required", 400, "BAD_REQUEST");
      const historyReason = body.historyReason === "ai_edit" ? "ai_edit" : body.historyReason === "manual" ? "manual" : undefined;
      return service.saveDoc(typeof body.workdir === "string" ? body.workdir : undefined, body.file, content, {
        ...(typeof body.expectedHash === "string" ? { expectedHash: body.expectedHash } : {}),
        ...(historyReason ? { historyReason } : {}),
      });
    } },
    { method: "GET", path: `${API_PREFIX}/comments`, handler: async ({ query }) => {
      const status = enumOr(query.get("status"), ["open", "resolved", "all"] as const, "open" as const);
      const threads = await service.listThreads(query.get("workdir") || undefined, query.get("file") || undefined, {
        status,
        includeContext: query.get("includeContext") === "true",
      });
      return { threads, seq: service.currentSeq() };
    } },
    { method: "POST", path: `${API_PREFIX}/comments/add`, handler: async ({ body }) =>
      service.addThread({
        workdir: typeof body.workdir === "string" ? body.workdir : undefined,
        file: str(typeof body.file === "string" ? body.file : null, "file"),
        scope: enumOr(body.scope, ["selection", "file"] as const, "selection" as const),
        ...(isRecord(body.anchor) ? { anchor: body.anchor as never } : {}),
        ...(typeof body.quote === "string" ? { quote: body.quote } : {}),
        ...(typeof body.hintLine === "number" ? { hintLine: body.hintLine } : {}),
        body: str(typeof body.body === "string" ? body.body : null, "body"),
        author: typeof body.author === "string" ? body.author : undefined,
        role: enumOr(body.role, ["human", "agent"] as const, "human" as const),
      }) },
    { method: "POST", path: `${API_PREFIX}/comments/reply`, handler: async ({ body }) =>
      service.replyThread({
        workdir: typeof body.workdir === "string" ? body.workdir : undefined,
        file: str(typeof body.file === "string" ? body.file : null, "file"),
        threadId: str(typeof body.threadId === "string" ? body.threadId : null, "threadId"),
        body: str(typeof body.body === "string" ? body.body : null, "body"),
        author: typeof body.author === "string" ? body.author : undefined,
        role: enumOr(body.role, ["human", "agent"] as const, "agent" as const),
      }) },
    { method: "POST", path: `${API_PREFIX}/comments/resolve`, handler: async ({ body }) =>
      service.resolveThread({
        workdir: typeof body.workdir === "string" ? body.workdir : undefined,
        file: str(typeof body.file === "string" ? body.file : null, "file"),
        threadId: str(typeof body.threadId === "string" ? body.threadId : null, "threadId"),
        status: enumOr(body.status, ["resolved", "open"] as const, "resolved" as const),
        resolutionNote: typeof body.resolutionNote === "string" ? body.resolutionNote : undefined,
      }) },
    { method: "POST", path: `${API_PREFIX}/comments/storage-mode`, handler: async ({ body }) =>
      service.setStorageMode(
        typeof body.workdir === "string" ? body.workdir : undefined,
        str(typeof body.file === "string" ? body.file : null, "file"),
        enumOr(body.targetMode, ["sidecar", "inline"] as const, "sidecar" as const),
      ) },
    { method: "POST", path: `${API_PREFIX}/comments/prune-resolved`, handler: async ({ body }) =>
      service.pruneResolved(typeof body.workdir === "string" ? body.workdir : undefined, str(typeof body.file === "string" ? body.file : null, "file")) },
    { method: "POST", path: `${API_PREFIX}/comments/edit-message`, handler: async ({ body }) =>
      service.editMessage({
        workdir: typeof body.workdir === "string" ? body.workdir : undefined,
        file: str(typeof body.file === "string" ? body.file : null, "file"),
        threadId: str(typeof body.threadId === "string" ? body.threadId : null, "threadId"),
        messageId: str(typeof body.messageId === "string" ? body.messageId : null, "messageId"),
        body: str(typeof body.body === "string" ? body.body : null, "body"),
      }) },
    { method: "POST", path: `${API_PREFIX}/comments/delete-message`, handler: async ({ body }) =>
      service.deleteMessage({
        workdir: typeof body.workdir === "string" ? body.workdir : undefined,
        file: str(typeof body.file === "string" ? body.file : null, "file"),
        threadId: str(typeof body.threadId === "string" ? body.threadId : null, "threadId"),
        messageId: str(typeof body.messageId === "string" ? body.messageId : null, "messageId"),
      }) },
    { method: "POST", path: `${API_PREFIX}/comments/delete`, handler: async ({ body }) =>
      service.deleteThread({
        workdir: typeof body.workdir === "string" ? body.workdir : undefined,
        file: str(typeof body.file === "string" ? body.file : null, "file"),
        threadId: str(typeof body.threadId === "string" ? body.threadId : null, "threadId"),
      }) },
    { method: "POST", path: `${API_PREFIX}/comments/restore-message`, handler: async ({ body }) => {
      if (!isRecord(body.thread) || !isRecord(body.message)) throw new ServiceError("thread snapshot and message are required", 400, "BAD_REQUEST");
      return service.restoreMessage({
        workdir: typeof body.workdir === "string" ? body.workdir : undefined,
        file: str(typeof body.file === "string" ? body.file : null, "file"),
        thread: body.thread as never,
        message: body.message as never,
      });
    } },
    { method: "POST", path: `${API_PREFIX}/comments/restore`, handler: async ({ body }) => {
      if (!isRecord(body.thread)) throw new ServiceError("thread snapshot is required", 400, "BAD_REQUEST");
      return service.restoreThread({
        workdir: typeof body.workdir === "string" ? body.workdir : undefined,
        file: str(typeof body.file === "string" ? body.file : null, "file"),
        thread: body.thread as never,
      });
    } },
    { method: "GET", path: `${API_PREFIX}/marks`, handler: async ({ query }) =>
      service.listMarks(query.get("workdir") || undefined, query.get("file") || undefined).then((marks) => ({ marks, seq: service.currentSeq() })) },
    { method: "POST", path: `${API_PREFIX}/marks/set`, handler: async ({ body }) => {
      const anchor = body.anchor;
      if (anchor !== undefined && !isRecord(anchor)) throw new ServiceError("anchor must be an object", 400, "BAD_REQUEST");
      const kind = body.kind;
      if (kind !== undefined && kind !== "keep" && kind !== "like" && kind !== "note" && kind !== "ai_tone" && kind !== "rewrite") {
        throw new ServiceError("kind must be one of keep | like | note | ai_tone | rewrite", 400, "BAD_REQUEST");
      }
      return service.setMark({
        workdir: typeof body.workdir === "string" ? body.workdir : undefined,
        file: str(typeof body.file === "string" ? body.file : null, "file"),
        ...(typeof body.id === "string" && body.id ? { id: body.id } : {}),
        kind,
        ...(typeof body.expectedHash === "string" ? { expectedHash: body.expectedHash } : {}),
        ...(anchor ? { anchor: anchor as never } : {}),
        ...(typeof body.quote === "string" ? { quote: body.quote } : {}),
        ...(typeof body.hintLine === "number" ? { hintLine: body.hintLine } : {}),
        ...(body.note === null ? { note: null } : typeof body.note === "string" ? { note: body.note } : {}),
      });
    } },
    { method: "POST", path: `${API_PREFIX}/marks/import`, handler: async ({ body }) =>
      service.importMarks(
        typeof body.workdir === "string" ? body.workdir : undefined,
        str(typeof body.file === "string" ? body.file : null, "file"),
        str(typeof body.sourceFile === "string" ? body.sourceFile : null, "sourceFile"),
      ) },
    { method: "POST", path: `${API_PREFIX}/marks/remove`, handler: async ({ body }) =>
      service.removeMark({
        workdir: typeof body.workdir === "string" ? body.workdir : undefined,
        file: str(typeof body.file === "string" ? body.file : null, "file"),
        id: str(typeof body.id === "string" ? body.id : null, "id"),
      }) },
    { method: "POST", path: `${API_PREFIX}/doc/apply-revision`, handler: async ({ body }) => {
      if (!isRecord(body.edits) && !Array.isArray(body.edits)) throw new ServiceError("edits must be an array", 400, "BAD_REQUEST");
      return service.applyRevision({
        workdir: typeof body.workdir === "string" ? body.workdir : undefined,
        file: str(typeof body.file === "string" ? body.file : null, "file"),
        baseHash: str(typeof body.baseHash === "string" ? body.baseHash : null, "baseHash"),
        edits: (body.edits as unknown[]).map((edit, index) => {
          const e = edit as Record<string, unknown>;
          if (!e || typeof e.from !== "number" || typeof e.to !== "number" || typeof e.insert !== "string") throw new ServiceError(`edit ${index} needs from, to, insert`, 400, "BAD_REQUEST");
          return { from: e.from, to: e.to, insert: e.insert };
        }),
      });
    } },
    { method: "GET", path: `${API_PREFIX}/watchlist`, handler: async ({ query }) =>
      service.watchlist.getStatus(query.get("workdir") || undefined) },
    { method: "POST", path: `${API_PREFIX}/watchlist/add`, handler: async ({ body }) =>
      service.watchlist.add(typeof body.workdir === "string" ? body.workdir : undefined, {
        ...(typeof body.file === "string" ? { file: body.file } : {}),
        ...(typeof body.dir === "string" ? { dir: body.dir } : {}),
      }) },
    { method: "POST", path: `${API_PREFIX}/watchlist/remove`, handler: async ({ body }) =>
      service.watchlist.remove(typeof body.workdir === "string" ? body.workdir : undefined, {
        ...(typeof body.file === "string" ? { file: body.file } : {}),
        ...(typeof body.dir === "string" ? { dir: body.dir } : {}),
      }) },
    { method: "POST", path: `${API_PREFIX}/watchlist/reset-baseline`, handler: async ({ body }) =>
      service.watchlist.resetBaseline(
        typeof body.workdir === "string" ? body.workdir : undefined,
        Array.isArray(body.files) ? body.files.filter((f): f is string => typeof f === "string") : undefined,
      ) },
    { method: "POST", path: `${API_PREFIX}/watchlist/clear-clean`, handler: async ({ body }) =>
      service.watchlist.clearClean(typeof body.workdir === "string" ? body.workdir : undefined) },
    { method: "POST", path: `${API_PREFIX}/watchlist/recover`, handler: async ({ body }) =>
      service.watchlist.recoverCorrupted(typeof body.workdir === "string" ? body.workdir : undefined) },
    ...buildTexRoutes(service, texRuntime),
    ...buildHistoryRoutes(service, texRuntime, { revealExecutor: options.revealExecutor }),
  ];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A highlighter mark reference as the editor sends it (see `InlineMarkRef` in core). */
function inlineMarkRef(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (value.kind === "keep" || value.kind === "like" || value.kind === "note" || value.kind === "ai_tone" || value.kind === "rewrite") && typeof value.quote === "string"
    && typeof value.startLine === "number" && typeof value.endLine === "number" && typeof value.insideSelection === "boolean"
    && (value.note === undefined || typeof value.note === "string");
}

/** Error → HTTP status mapping shared by every route. */
export function statusOf(error: unknown): { status: number; message: string; code: string; details?: Record<string, unknown> } {
  if (error instanceof ServiceError || error instanceof PathError) {
    const details = (error as ServiceError).details;
    return { status: error.status, message: error.message, code: error.code, ...(details ? { details } : {}) };
  }
  const declared = error as { status?: unknown; code?: unknown; message?: unknown };
  if (typeof declared?.status === "number" && typeof declared?.code === "string") {
    return { status: declared.status, message: String(declared.message ?? error), code: declared.code };
  }
  return { status: 500, message: `internal error: ${String((error as Error)?.message ?? error)}`, code: "INTERNAL" };
}

/** Register every route on `ctx.connection.fetch`; one Cordis effect disposes them all. */
export function registerRoutes(ctx: RouteContext, service: CommentService, options: RouteOptions = {}): () => void {
  const routes = buildRoutes(service, options);
  return ctx.effect(() => {
    const disposers: Array<() => Promise<void>> = [];
    for (const route of routes) {
      disposers.push(ctx.connection.fetch.register({
        path: route.path,
        methods: [route.method],
        requestBody: "buffered",
        fetch: async (request: Request) => {
          if (route.respond) {
            try {
              const url = new URL(request.url);
              let body: Record<string, unknown> = {};
              if (request.method === "POST") {
                const raw = await request.text();
                if (raw.trim()) {
                  const parsed: unknown = JSON.parse(raw);
                  if (!isRecord(parsed)) throw new ServiceError("JSON body must be an object", 400, "BAD_REQUEST");
                  body = parsed;
                }
              }
              return await route.respond({ query: url.searchParams, body }, request);
            } catch (error) {
              const { status, message, code, details } = statusOf(error);
              return Response.json({ ok: false, error: { code, message, ...(details ? { details } : {}) } }, { status });
            }
          }
          try {
            const url = new URL(request.url);
            if (!route.handler) throw new ServiceError("route has no handler", 500, "INTERNAL");
            let body: Record<string, unknown> = {};
            if (route.method === "POST") {
              const text = await request.text();
              if (text.trim()) {
                const parsed: unknown = JSON.parse(text);
                if (!isRecord(parsed)) throw new ServiceError("JSON body must be an object", 400, "BAD_REQUEST");
                body = parsed;
              }
            }
            const value = await route.handler({ query: url.searchParams, body });
            return Response.json({ ok: true, ...((typeof value === "object" && value !== null ? value : { value }) as Record<string, unknown>) });
          } catch (error) {
            if (error instanceof SyntaxError) {
              return Response.json({ ok: false, error: { code: "BAD_JSON", message: "request body is not valid JSON" } }, { status: 400 });
            }
            const { status, message, code, details } = statusOf(error);
            return Response.json({ ok: false, error: { code, message, ...(details ? { details } : {}) } }, { status });
          }
        },
      }));
    }
    return () => {
      for (const dispose of disposers) void dispose();
    };
  }, "dsh-doc-studio: /api/doc-studio routes");
}
