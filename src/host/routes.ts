/**
 * Same-origin REST + exact Fetch routes under /api/doc-studio.
 *
 * `ctx.connection.fetch.register` matches exact paths only (docs/STEP0-HOST-CONTRACT.md §2.1),
 * so every endpoint is its own route; methods are limited to GET / HEAD / POST.
 */
import { randomBytes } from "node:crypto";
import { link, lstat, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { API_PREFIX, type CommentService, isInside, PathError, resolveDocPath, ServiceError, SUPPORTED_EXTENSIONS, toPosix } from "@dsh-doc-studio/core";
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
const MAX_UPLOAD_IMAGE_BYTES = 20 * 1024 * 1024;
/** 20 MiB base64 (~26.7 MiB) + JSON envelope overhead; reject oversized POST payloads before JSON.parse. */
const MAX_JSON_BODY_BYTES = 28 * 1024 * 1024;

const MIME_TO_EXT: Record<string, { ext: string; mime: string }> = {
  "image/png": { ext: ".png", mime: "image/png" },
  "image/jpeg": { ext: ".jpg", mime: "image/jpeg" },
  "image/jpg": { ext: ".jpg", mime: "image/jpeg" },
  "image/webp": { ext: ".webp", mime: "image/webp" },
  "image/gif": { ext: ".gif", mime: "image/gif" },
  "image/avif": { ext: ".avif", mime: "image/avif" },
  "image/bmp": { ext: ".bmp", mime: "image/bmp" },
};

const EXT_TO_UPLOAD: Record<string, { ext: string; mime: string }> = {
  ".png": { ext: ".png", mime: "image/png" },
  ".jpg": { ext: ".jpg", mime: "image/jpeg" },
  ".jpeg": { ext: ".jpg", mime: "image/jpeg" },
  ".webp": { ext: ".webp", mime: "image/webp" },
  ".gif": { ext: ".gif", mime: "image/gif" },
  ".avif": { ext: ".avif", mime: "image/avif" },
  ".bmp": { ext: ".bmp", mime: "image/bmp" },
};

const AVIF_BRANDS = new Set(["avif", "avis"]);

function hasAvifBrand(buf: Buffer): boolean {
  if (buf.length < 16 || buf.subarray(4, 8).toString("ascii") !== "ftyp") return false;
  const boxSize = Math.min(buf.length, Math.max(16, Math.min(buf.readUInt32BE(0) || buf.length, 64)));
  const major = buf.subarray(8, 12).toString("ascii");
  if (AVIF_BRANDS.has(major)) return true;
  // Compatible brands start at offset 16 (after 4-byte minor_version at 12..15).
  for (let off = 16; off + 4 <= boxSize; off += 4) {
    if (AVIF_BRANDS.has(buf.subarray(off, off + 4).toString("ascii"))) return true;
  }
  return false;
}

function matchesImageMagic(ext: string, buf: Buffer): boolean {
  if (buf.length < 4) return false;
  switch (ext) {
    case ".png":
      return (
        buf.length >= 8 &&
        buf[0] === 0x89 &&
        buf[1] === 0x50 &&
        buf[2] === 0x4e &&
        buf[3] === 0x47 &&
        buf[4] === 0x0d &&
        buf[5] === 0x0a &&
        buf[6] === 0x1a &&
        buf[7] === 0x0a
      );
    case ".jpg":
      return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    case ".gif":
      return buf.length >= 6 && (buf.subarray(0, 6).toString("ascii") === "GIF87a" || buf.subarray(0, 6).toString("ascii") === "GIF89a");
    case ".webp":
      return buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP";
    case ".bmp":
      return buf.length >= 14 && buf[0] === 0x42 && buf[1] === 0x4d && buf.readUInt32LE(2) >= 14;
    case ".avif":
      return hasAvifBrand(buf);
    default:
      return false;
  }
}

async function assertPathInsideRoot(root: string, target: string): Promise<void> {
  if (!isInside(root, target)) throw new PathError(`path escapes workdir: ${target}`);
  let current = target;
  for (;;) {
    try {
      const real = await realpath(current);
      if (!isInside(root, real)) throw new PathError(`path escapes workdir through a symlink: ${target}`);
      return;
    } catch (error) {
      if (error instanceof PathError) throw error;
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT") {
        throw new PathError(`path cannot be verified inside workdir (${code ?? "error"}): ${target}`);
      }
      const parent = resolve(current, "..");
      if (parent === current) throw new PathError(`path cannot be verified inside workdir: ${target}`);
      current = parent;
    }
  }
}

async function assertSafeAssetsDir(root: string, assetsDir: string): Promise<void> {
  await assertPathInsideRoot(root, assetsDir);
  try {
    const info = await lstat(assetsDir);
    if (info.isSymbolicLink()) {
      throw new PathError(`assets directory cannot be a symlink: ${assetsDir}`);
    }
    if (!info.isDirectory()) {
      throw new PathError(`assets path exists and is not a directory: ${assetsDir}`);
    }
    const real = await realpath(assetsDir);
    if (!isInside(root, real)) {
      throw new PathError(`assets directory escapes workdir: ${assetsDir}`);
    }
  } catch (error) {
    if (error instanceof PathError) throw error;
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
      throw new PathError(`cannot inspect assets directory: ${assetsDir}`);
    }
  }
}

async function commitExclusiveAsset(tmpAbs: string, finalAbs: string, buf: Buffer): Promise<void> {
  try {
    await link(tmpAbs, finalAbs);
    await rm(tmpAbs, { force: true }).catch(() => {});
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EEXIST") throw error;
    // Fallback for filesystems that disallow hardlinks: use kernel-atomic `O_CREAT | O_EXCL` (`wx`)
    // so an existing target can never be overwritten.
    if (code === "EXDEV" || code === "EPERM" || code === "ENOSYS" || code === "EOPNOTSUPP") {
      await writeFile(finalAbs, buf, { flag: "wx" });
      await rm(tmpAbs, { force: true }).catch(() => {});
      return;
    }
    throw error;
  }
}

async function uploadLocalImageAsset(service: CommentService, body: Record<string, unknown>) {
  const file = str(typeof body.file === "string" ? body.file : null, "file");
  const rawData = typeof body.dataBase64 === "string" ? body.dataBase64.trim() : "";
  if (!rawData) throw new ServiceError("dataBase64 is required", 400, "BAD_REQUEST");

  let mimeInput = typeof body.mimeType === "string" ? body.mimeType.trim().toLowerCase().split(";")[0]! : "";
  let b64 = rawData;
  const dataUrlMatch = /^data:([^;,\s]+);base64,(.+)$/i.exec(rawData);
  if (dataUrlMatch) {
    if (!mimeInput) mimeInput = dataUrlMatch[1]!.toLowerCase();
    b64 = dataUrlMatch[2]!;
  }
  b64 = b64.replace(/\s+/g, "");

  const filename = typeof body.filename === "string" ? body.filename.trim() : "";
  const fileExt = filename ? extname(filename).toLowerCase() : "";
  const allowExtFallback = !mimeInput || mimeInput === "application/octet-stream";
  const spec =
    (mimeInput && MIME_TO_EXT[mimeInput]) ||
    (allowExtFallback && fileExt ? EXT_TO_UPLOAD[fileExt] : null) ||
    null;
  if (!spec) {
    throw new ServiceError(`unsupported image type: ${mimeInput || fileExt || "(unknown)"}`, 400, "UNSUPPORTED_IMAGE_TYPE");
  }

  const maxB64Len = Math.ceil((MAX_UPLOAD_IMAGE_BYTES * 4) / 3) + 16;
  if (b64.length > maxB64Len) {
    throw new ServiceError("image exceeds 20 MB upload limit", 413, "PAYLOAD_TOO_LARGE");
  }
  const buf = Buffer.from(b64, "base64");
  if (buf.length === 0) throw new ServiceError("image payload is empty", 400, "INVALID_IMAGE_DATA");
  if (buf.length > MAX_UPLOAD_IMAGE_BYTES) {
    throw new ServiceError("image exceeds 20 MB upload limit", 413, "PAYLOAD_TOO_LARGE");
  }
  if (!matchesImageMagic(spec.ext, buf)) {
    throw new ServiceError(`image content does not match ${spec.mime}`, 400, "INVALID_IMAGE_DATA");
  }

  const root = await service.workdir(typeof body.workdir === "string" ? body.workdir : undefined);
  const { abs: docAbs, rel: docRel } = await resolveDocPath(root, file);
  const docLower = docRel.toLowerCase();
  if (!SUPPORTED_EXTENSIONS.some((ext) => docLower.endsWith(ext))) {
    throw new ServiceError(`target document must be a Markdown or LaTeX file: ${docRel}`, 400, "UNSUPPORTED_DOCUMENT");
  }
  let docInfo;
  try {
    docInfo = await stat(docAbs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      throw new ServiceError(`target document does not exist: ${docRel}`, 404, "DOC_NOT_FOUND");
    }
    throw error;
  }
  if (!docInfo.isFile()) {
    throw new ServiceError(`target document is not a regular file: ${docRel}`, 400, "NOT_A_FILE");
  }

  const assetsDir = join(dirname(docAbs), ".assets");
  await assertSafeAssetsDir(root, assetsDir);
  await mkdir(assetsDir, { recursive: true });
  await assertSafeAssetsDir(root, assetsDir);

  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
    "-",
    String(now.getHours()).padStart(2, "0"),
    String(now.getMinutes()).padStart(2, "0"),
    String(now.getSeconds()).padStart(2, "0"),
  ].join("");

  let outName = "";
  let finalAbs = "";
  for (let attempt = 0; attempt < 5; attempt++) {
    outName = `image-${stamp}-${randomBytes(6).toString("hex")}${spec.ext}`;
    finalAbs = join(assetsDir, outName);
    await assertSafeAssetsDir(root, assetsDir);
    await assertPathInsideRoot(root, finalAbs);

    const tmpAbs = join(assetsDir, `.${outName}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
    let tmpCreated = false;
    try {
      await writeFile(tmpAbs, buf, { flag: "wx" });
      tmpCreated = true;
      await assertSafeAssetsDir(root, assetsDir);
      await commitExclusiveAsset(tmpAbs, finalAbs, buf);
      break;
    } catch (error) {
      if (tmpCreated) await rm(tmpAbs, { force: true }).catch(() => {});
      if ((error as NodeJS.ErrnoException | undefined)?.code === "EEXIST" && attempt < 4) {
        continue;
      }
      throw error;
    }
  }

  return {
    relPath: `.assets/${outName}`,
    workspaceRelPath: toPosix(relative(root, finalAbs)),
    bytes: buf.length,
    mimeType: spec.mime,
  };
}

async function serveLocalImageAsset(service: CommentService, query: URLSearchParams, request?: Request): Promise<Response> {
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

  const etag = `W/"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
  const lastModified = info.mtime.toUTCString();
  // Always revalidate local assets with ETag/304 (zero disk read on hit, instant freshness on overwrite).
  const baseHeaders: Record<string, string> = {
    "cache-control": "private, no-cache",
    etag,
    "last-modified": lastModified,
    "x-content-type-options": "nosniff",
    ...(ext === ".svg" ? { "content-security-policy": "sandbox" } : {}),
  };

  if (request) {
    const ifNoneMatch = request.headers.get("if-none-match");
    if (ifNoneMatch) {
      const tags = ifNoneMatch.split(",").map((t) => t.trim());
      if (tags.includes("*") || tags.includes(etag) || tags.includes(etag.replace(/^W\//, ""))) {
        return new Response(null, { status: 304, headers: baseHeaders });
      }
    } else {
      const ifModifiedSince = request.headers.get("if-modified-since");
      if (ifModifiedSince) {
        const sinceMs = Date.parse(ifModifiedSince);
        if (Number.isFinite(sinceMs) && Math.floor(info.mtimeMs / 1000) * 1000 <= sinceMs) {
          return new Response(null, { status: 304, headers: baseHeaders });
        }
      }
    }
  }

  const bytes = await readFile(absPath);
  return new Response(bytes, {
    status: 200,
    headers: {
      "content-type": mime,
      ...baseHeaders,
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

export interface Route {
  method: "GET" | "POST";
  path: string;
  handler?: Handler;
  respond?: Responder;
  /** Optional UTF-8 byte cap enforced before JSON.parse (scoped to upload routes). */
  maxBodyBytes?: number;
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
    { method: "GET", path: `${API_PREFIX}/asset`, respond: ({ query }, request) => serveLocalImageAsset(service, query, request) },
    { method: "POST", path: `${API_PREFIX}/asset/upload`, maxBodyBytes: MAX_JSON_BODY_BYTES, handler: ({ body }) => uploadLocalImageAsset(service, body) },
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

export async function readJsonBodyLimited(request: Request, maxBodyBytes?: number): Promise<Record<string, unknown>> {
  if (typeof maxBodyBytes === "number") {
    const declaredLen = Number(request.headers.get("content-length") ?? "");
    if (Number.isFinite(declaredLen) && declaredLen > maxBodyBytes) {
      throw new ServiceError("request body exceeds size limit", 413, "PAYLOAD_TOO_LARGE");
    }
  }
  const raw = await request.text();
  if (typeof maxBodyBytes === "number" && Buffer.byteLength(raw, "utf8") > maxBodyBytes) {
    throw new ServiceError("request body exceeds size limit", 413, "PAYLOAD_TOO_LARGE");
  }
  if (!raw.trim()) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) throw new ServiceError("JSON body must be an object", 400, "BAD_REQUEST");
  return parsed;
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
              const body = request.method === "POST" ? await readJsonBodyLimited(request, route.maxBodyBytes) : {};
              return await route.respond({ query: url.searchParams, body }, request);
            } catch (error) {
              if (error instanceof SyntaxError) {
                return Response.json({ ok: false, error: { code: "BAD_JSON", message: "request body is not valid JSON" } }, { status: 400 });
              }
              const { status, message, code, details } = statusOf(error);
              return Response.json({ ok: false, error: { code, message, ...(details ? { details } : {}) } }, { status });
            }
          }
          try {
            const url = new URL(request.url);
            if (!route.handler) throw new ServiceError("route has no handler", 500, "INTERNAL");
            const body = route.method === "POST" ? await readJsonBodyLimited(request, route.maxBodyBytes) : {};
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
