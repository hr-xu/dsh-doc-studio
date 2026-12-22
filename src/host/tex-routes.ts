/**
 * Host HTTP routes for LaTeX PDF review, isolated incremental compilation,
 * pure-JS SyncTeX bidirectional queries, project-wide annotations, and
 * same-origin `pdf.worker.min.mjs` serving.
 */
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  API_PREFIX,
  ServiceError,
  SyncTexStore,
  TexCompiler,
  alignPdfSelectionToTex,
  createTextQuoteAnchor,
  discoverTexProject,
  findEnclosingTexEnv,
  forwardSync,
  inverseSyncPoint,
  resolveDocPath,
  resolveWorkdir,
  type CommentService,
  type PdfRect,
  type SyncTexPageSize,
  type TexEngineChoice,
} from "@dsh-doc-studio/core";

export interface TexRouteEntry {
  method: "GET" | "POST";
  path: string;
  handler?: (input: { query: URLSearchParams; body: Record<string, unknown> }) => Promise<unknown>;
  respond?: (input: { query: URLSearchParams; body: Record<string, unknown> }, request: Request) => Promise<Response>;
}

const VALID_ENGINES = new Set<TexEngineChoice>(["auto", "pdflatex", "xelatex", "lualatex", "tectonic"]);

function reqStr(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ServiceError(`missing parameter: ${name}`, 400, "BAD_REQUEST");
  }
  return value;
}

function optStr(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function parseRect(value: unknown): PdfRect | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const r = value as Record<string, unknown>;
  if (typeof r.x !== "number" || typeof r.y !== "number" || typeof r.w !== "number" || typeof r.h !== "number") return undefined;
  const clamp = (n: number) => Math.max(0, Math.min(1, n));
  return { x: clamp(r.x), y: clamp(r.y), w: clamp(r.w), h: clamp(r.h) };
}

function resolvePdfWorkerFile(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    // Bundled release path (`dist/host/index.js` -> `dist/tex/pdf.worker.min.mjs`)
    resolve(here, "../tex/pdf.worker.min.mjs"),
    // Repo root relative from `src/host/tex-routes.ts`
    resolve(here, "../../dist/tex/pdf.worker.min.mjs"),
    resolve(here, "../../packages/editor/node_modules/pdfjs-dist/build/pdf.worker.min.mjs"),
    resolve(here, "../../node_modules/pdfjs-dist/build/pdf.worker.min.mjs"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

export interface TexRouteRuntime {
  compiler: TexCompiler;
  synctex: SyncTexStore;
  dispose(): void;
}

export function createTexRuntime(options?: { cacheBaseDir?: string }): TexRouteRuntime {
  const compiler = new TexCompiler(options);
  const synctex = new SyncTexStore();
  return {
    compiler,
    synctex,
    dispose() {
      compiler.dispose();
      synctex.clear();
    },
  };
}

/** Build the 7 exact-path `/api/doc-studio/tex/*` routes. */
export function buildTexRoutes(service: CommentService, runtime: TexRouteRuntime): TexRouteEntry[] {
  const { compiler, synctex } = runtime;
  let cachedWorkerBytes: Buffer | null = null;

  return [
    {
      method: "GET",
      path: `${API_PREFIX}/tex/project`,
      handler: async ({ query }) => {
        const workdir = await service.workdir(query.get("workdir") || undefined);
        const file = reqStr(query.get("file"), "file");
        const rootFile = optStr(query.get("root"));
        const info = await compiler.inspectProject(workdir, file, rootFile);
        await service.watchTexProjectFiles(workdir, info.projectFiles).catch(() => {});
        return info;
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/tex/compile`,
      handler: async ({ body }) => {
        const workdir = await service.workdir(optStr(body.workdir));
        const file = reqStr(body.file, "file");
        const rootFile = optStr(body.rootFile);
        const rawEngine = optStr(body.engine);
        const buildId = optStr(body.buildId);
        const engine: TexEngineChoice = rawEngine && VALID_ENGINES.has(rawEngine as TexEngineChoice)
          ? (rawEngine as TexEngineChoice)
          : "auto";
        const result = await compiler.compile({ workdir, file, rootFile, engine, ...(buildId ? { buildId } : {}) });
        // Do not leak absolute host temp paths over HTTP; client fetches PDF via `/tex/pdf`.
        return {
          compiled: result.ok && result.toolchain !== "existing-pdf",
          ...(result.cancelled ? { cancelled: true } : {}),
          ...(result.buildId ? { buildId: result.buildId } : {}),
          rootFile: result.rootFile,
          engine: result.engine,
          toolchain: result.toolchain,
          pdfVersion: result.pdfVersion,
          hasPdf: result.pdfPath !== null,
          durationMs: result.durationMs,
          errors: result.errors,
          warnings: result.warnings,
          logTail: result.logTail,
          synctexReady: result.synctexReady,
        };
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/tex/cancel`,
      handler: async ({ body }) => {
        const workdir = await service.workdir(optStr(body.workdir));
        const file = reqStr(body.file, "file");
        const rootFile = optStr(body.rootFile);
        const buildId = optStr(body.buildId);
        const cancelled = await compiler.cancelForFile(workdir, file, rootFile, buildId);
        return { ok: true, cancelled };
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/tex/pdf`,
      respond: async ({ query }, request) => {
        const workdir = await service.workdir(query.get("workdir") || undefined);
        const file = reqStr(query.get("file"), "file");
        const rootFile = optStr(query.get("root"));
        const artifacts = await compiler.resolveArtifacts(workdir, file, rootFile);
        if (!artifacts.pdfPath) {
          throw new ServiceError("compiled PDF not available yet", 404, "PDF_NOT_FOUND");
        }
        const etag = artifacts.pdfVersion ? `"${artifacts.pdfVersion}"` : undefined;
        if (etag && request.headers.get("if-none-match") === etag) {
          return new Response(null, { status: 304, headers: { etag, "cache-control": "no-cache" } });
        }
        const bytes = await readFile(artifacts.pdfPath);
        return new Response(bytes, {
          status: 200,
          headers: {
            "content-type": "application/pdf",
            "cache-control": "no-cache",
            "x-content-type-options": "nosniff",
            ...(etag ? { etag } : {}),
          },
        });
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/tex/pdf-worker.mjs`,
      respond: async () => {
        if (!cachedWorkerBytes) {
          const workerFile = resolvePdfWorkerFile();
          if (!workerFile) {
            throw new ServiceError("pdf.worker.min.mjs not found in plugin bundle", 404, "WORKER_NOT_FOUND");
          }
          cachedWorkerBytes = await readFile(workerFile);
        }
        return new Response(cachedWorkerBytes, {
          status: 200,
          headers: {
            "content-type": "text/javascript; charset=utf-8",
            "cache-control": "public, max-age=3600",
            "x-content-type-options": "nosniff",
          },
        });
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/tex/synctex/forward`,
      handler: async ({ body }) => {
        const workdir = await service.workdir(optStr(body.workdir));
        const file = reqStr(body.file, "file");
        const rootFile = optStr(body.rootFile);
        const rawTargets = Array.isArray(body.targets) ? body.targets : [];
        if (rawTargets.length > 200) {
          throw new ServiceError("too many forward sync targets (max 200)", 400, "BAD_REQUEST");
        }
        const artifacts = await compiler.resolveArtifacts(workdir, file, rootFile);
        if (!artifacts.synctexPath) {
          return { synctexReady: false, hits: rawTargets.map(() => []) };
        }
        const canonWorkdir = await resolveWorkdir(workdir);
        const absRoot = (await resolveDocPath(canonWorkdir, artifacts.rootFile)).abs;
        const index = await synctex.load(artifacts.synctexPath, canonWorkdir, dirname(absRoot));
        if (!index) return { synctexReady: false, hits: rawTargets.map(() => []) };

        const pageSizes = new Map<number, SyncTexPageSize>();
        if (typeof body.pageSizes === "object" && body.pageSizes !== null && !Array.isArray(body.pageSizes)) {
          for (const [k, v] of Object.entries(body.pageSizes as Record<string, unknown>)) {
            const p = Number(k);
            if (Number.isFinite(p) && typeof v === "object" && v !== null) {
              const s = v as Record<string, unknown>;
              if (typeof s.width === "number" && typeof s.height === "number" && s.width > 0 && s.height > 0) {
                pageSizes.set(p, { width: s.width, height: s.height });
              }
            }
          }
        }

        const hits = rawTargets.map((item) => {
          if (typeof item !== "object" || item === null) return [];
          const t = item as Record<string, unknown>;
          if (typeof t.file !== "string" || typeof t.startLine !== "number" || !Number.isSafeInteger(t.startLine) || t.startLine < 1 || t.startLine > 1_000_000) return [];
          const endLine =
            typeof t.endLine === "number" && Number.isSafeInteger(t.endLine) && t.endLine >= t.startLine
              ? Math.min(t.endLine, t.startLine + 2000)
              : undefined;
          return forwardSync(
            index,
            {
              file: t.file,
              startLine: t.startLine,
              ...(endLine !== undefined ? { endLine } : {}),
            },
            pageSizes.size > 0 ? pageSizes : undefined,
          );
        });
        return { synctexReady: true, pageCount: index.pageCount, hits };
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/tex/synctex/inverse`,
      handler: async ({ body }) => {
        const workdir = await service.workdir(optStr(body.workdir));
        const file = reqStr(body.file, "file");
        const rootFile = optStr(body.rootFile);
        const page = typeof body.page === "number" && body.page >= 1 ? Math.floor(body.page) : 0;
        const x = typeof body.x === "number" ? body.x : -1;
        const y = typeof body.y === "number" ? body.y : -1;
        if (page < 1 || x < 0 || x > 1 || y < 0 || y > 1) {
          throw new ServiceError("page (>=1) and normalized x, y in [0,1] are required", 400, "BAD_REQUEST");
        }
        const artifacts = await compiler.resolveArtifacts(workdir, file, rootFile);
        if (!artifacts.synctexPath) {
          return { hit: null, synctexReady: false };
        }
        const canonWorkdir = await resolveWorkdir(workdir);
        const absRoot = (await resolveDocPath(canonWorkdir, artifacts.rootFile)).abs;
        const index = await synctex.load(artifacts.synctexPath, canonWorkdir, dirname(absRoot));
        if (!index) return { hit: null, synctexReady: false };

        let pageSize: SyncTexPageSize | undefined;
        if (typeof body.pageSize === "object" && body.pageSize !== null) {
          const ps = body.pageSize as Record<string, unknown>;
          if (typeof ps.width === "number" && typeof ps.height === "number" && ps.width > 0 && ps.height > 0) {
            pageSize = { width: ps.width, height: ps.height };
          }
        }

        const point = inverseSyncPoint(index, page, x, y, pageSize);
        if (!point) return { hit: null, synctexReady: true };

        const kind = body.kind === "region" ? "region" : body.kind === "text" ? "text" : "jump";
        const selectedText = optStr(body.selectedText);
        const singleRect = parseRect(body.rect);
        const rawRects = Array.isArray(body.rects)
          ? body.rects.map(parseRect).filter((r): r is PdfRect => r !== undefined)
          : singleRect
            ? [singleRect]
            : [];

        if (kind === "jump") {
          return { synctexReady: true, hit: { file: point.file, line: point.line, page: point.page } };
        }

        let sourceText: string;
        let resolvedRel = point.file;
        try {
          const doc = await resolveDocPath(canonWorkdir, point.file);
          resolvedRel = doc.rel;
          sourceText = await readFile(doc.abs, "utf8");
        } catch {
          return { synctexReady: true, hit: { file: point.file, line: point.line, page: point.page } };
        }

        if (kind === "region") {
          const env = findEnclosingTexEnv(sourceText, point.line);
          if (env) {
            // Keep anchor concise (up to 400 chars from start of environment) so quote displays cleanly
            const spanEnd = Math.min(env.to, env.from + 400);
            const anchor = createTextQuoteAnchor(sourceText, env.from, spanEnd);
            if (rawRects.length > 0) {
              anchor.pdfHint = { page: point.page, rects: rawRects, kind: "region" };
            }
            return {
              synctexReady: true,
              hit: {
                file: resolvedRel,
                line: env.startLine,
                startLine: env.startLine,
                endLine: env.endLine,
                page: point.page,
                envName: env.envName,
                anchor,
              },
            };
          }
          const aligned = alignPdfSelectionToTex(sourceText, point.line, selectedText ?? "");
          if (rawRects.length > 0) {
            aligned.anchor.pdfHint = { page: point.page, rects: rawRects, kind: "region" };
          }
          return {
            synctexReady: true,
            hit: {
              file: resolvedRel,
              line: aligned.startLine,
              startLine: aligned.startLine,
              endLine: aligned.endLine,
              page: point.page,
              anchor: aligned.anchor,
            },
          };
        }

        // `kind === "text"`: align PDF text selection to exact `.tex` source anchor
        const aligned = alignPdfSelectionToTex(sourceText, point.line, selectedText ?? "");
        if (rawRects.length > 0) {
          aligned.anchor.pdfHint = { page: point.page, rects: rawRects, kind: "text" };
        }
        return {
          synctexReady: true,
          hit: {
            file: resolvedRel,
            line: aligned.startLine,
            startLine: aligned.startLine,
            endLine: aligned.endLine,
            page: point.page,
            anchor: aligned.anchor,
          },
        };
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/tex/project-annotations`,
      handler: async ({ body }) => {
        const workdir = await service.workdir(optStr(body.workdir));
        const file = reqStr(body.file, "file");
        const rootFile = optStr(body.rootFile);
        const project = await discoverTexProject(workdir, file, rootFile);
        await service.watchTexProjectFiles(workdir, project.projectFiles).catch(() => {});

        const allThreads = [];
        const allMarks = [];
        for (const rel of project.projectFiles) {
          try {
            const { threads, marks } = await service.loadDocAnnotations(workdir, rel);
            for (const thread of threads) {
              const range = thread.resolvedRange;
              allThreads.push({
                ...thread,
                ...(range ? { currentStartLine: range.startLine, currentEndLine: range.endLine } : {}),
              });
            }
            for (const mark of marks) {
              const range = mark.resolvedRange;
              allMarks.push({
                ...mark,
                ...(range ? { currentStartLine: range.startLine, currentEndLine: range.endLine } : {}),
              });
            }
          } catch {
            // Skip unreadable or missing included file
          }
        }
        return {
          rootFile: project.rootFile,
          projectFiles: project.projectFiles,
          threads: allThreads,
          marks: allMarks,
          seq: service.currentSeq(),
        };
      },
    },
  ];
}
