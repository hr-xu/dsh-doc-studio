/**
 * Host HTTP routes for built-in local version history and OS file quick-actions
 * (Reveal in Finder / Explorer, Open with default app).
 */
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { API_PREFIX, ServiceError, resolveDocPath, type CommentService } from "@dsh-doc-studio/core";
import type { TexRouteRuntime } from "./tex-routes.js";

const execFileAsync = promisify(execFile);

export type RevealAction = "reveal" | "open";
export type RevealTarget = "doc" | "pdf";
export type RevealExecutor = (absPath: string, action: RevealAction) => Promise<void>;

export interface HistoryRouteEntry {
  method: "GET" | "POST";
  path: string;
  handler: (input: { query: URLSearchParams; body: Record<string, unknown> }) => Promise<unknown>;
}

function reqStr(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ServiceError(`missing parameter: ${name}`, 400, "BAD_REQUEST");
  }
  return value;
}

function optStr(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** Invoke the OS file manager or default app safely via `execFile` (never shell-interpolated). */
export async function defaultRevealExecutor(absPath: string, action: RevealAction): Promise<void> {
  const platform = process.platform;
  if (platform === "darwin") {
    const args = action === "reveal" ? ["-R", absPath] : [absPath];
    await execFileAsync("open", args, { timeout: 10_000 });
    return;
  }
  if (platform === "win32") {
    if (action === "reveal") {
      await execFileAsync("explorer.exe", [`/select,${absPath}`], { timeout: 10_000 }).catch(() => {
        // explorer.exe often exits with code 1 even on success.
      });
    } else {
      await execFileAsync("rundll32.exe", ["url.dll,FileProtocolHandler", absPath], { timeout: 10_000 });
    }
    return;
  }
  // Linux / BSD
  const target = action === "reveal" ? dirname(absPath) : absPath;
  await execFileAsync("xdg-open", [target], { timeout: 10_000 });
}

/** Build the 7 exact-path `/api/doc-studio/history/*` & `/api/doc-studio/file/reveal` routes. */
export function buildHistoryRoutes(
  service: CommentService,
  texRuntime: TexRouteRuntime,
  options: { revealExecutor?: RevealExecutor } = {},
): HistoryRouteEntry[] {
  const executeReveal = options.revealExecutor ?? defaultRevealExecutor;

  const requireHistory = () => {
    if (!service.history) throw new ServiceError("version history is disabled", 503, "HISTORY_UNAVAILABLE");
    return service.history;
  };

  return [
    {
      method: "GET",
      path: `${API_PREFIX}/history/list`,
      handler: async ({ query }) => {
        const history = requireHistory();
        const file = reqStr(query.get("file"), "file");
        const limitRaw = query.get("limit");
        const limit = limitRaw ? Math.max(1, Math.min(200, Number.parseInt(limitRaw, 10) || 80)) : undefined;
        const milestonesOnly = query.get("milestonesOnly") === "true";
        return history.listSnapshots(query.get("workdir") || undefined, file, {
          ...(limit !== undefined ? { limit } : {}),
          milestonesOnly,
        });
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/history/snapshot`,
      handler: async ({ query }) => {
        const history = requireHistory();
        const file = reqStr(query.get("file"), "file");
        const snapshotId = reqStr(query.get("snapshotId"), "snapshotId");
        const diffWithCurrent = query.get("diffWithCurrent") === "true";
        return history.getSnapshot(query.get("workdir") || undefined, file, snapshotId, { diffWithCurrent });
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/history/milestone`,
      handler: async ({ body }) => {
        const history = requireHistory();
        const file = reqStr(body.file, "file");
        const label = reqStr(body.label, "label");
        return history.createMilestone({
          workdir: optStr(body.workdir),
          file,
          label,
          includeTexProject: body.includeTexProject === true,
        });
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/history/update`,
      handler: async ({ body }) => {
        const history = requireHistory();
        const file = reqStr(body.file, "file");
        const snapshotId = reqStr(body.snapshotId, "snapshotId");
        const pinned = typeof body.pinned === "boolean" ? body.pinned : undefined;
        const label = body.label === null ? null : typeof body.label === "string" ? body.label : undefined;
        const entry = await history.updateSnapshot({
          workdir: optStr(body.workdir),
          file,
          snapshotId,
          ...(pinned !== undefined ? { pinned } : {}),
          ...(label !== undefined ? { label } : {}),
        });
        return { entry };
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/history/restore`,
      handler: async ({ body }) => {
        const history = requireHistory();
        const file = reqStr(body.file, "file");
        const snapshotId = optStr(body.snapshotId);
        const content = typeof body.content === "string" ? body.content : undefined;
        if (snapshotId === undefined && content === undefined) {
          throw new ServiceError("snapshotId or content is required", 400, "BAD_REQUEST");
        }
        return history.restore({
          workdir: optStr(body.workdir),
          file,
          ...(snapshotId !== undefined ? { snapshotId } : {}),
          ...(content !== undefined ? { content } : {}),
          ...(typeof body.expectedHash === "string" ? { expectedHash: body.expectedHash } : {}),
          restoreGroup: body.restoreGroup === true,
        });
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/history/export`,
      handler: async ({ body }) => {
        const history = requireHistory();
        const file = reqStr(body.file, "file");
        const snapshotId = reqStr(body.snapshotId, "snapshotId");
        return history.exportCopy({
          workdir: optStr(body.workdir),
          file,
          snapshotId,
        });
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/file/reveal`,
      handler: async ({ body }) => {
        const root = await service.workdir(optStr(body.workdir));
        const file = reqStr(body.file, "file");
        const action: RevealAction = body.action === "open" ? "open" : "reveal";
        const target: RevealTarget = body.target === "pdf" ? "pdf" : "doc";

        let targetPath: string;
        if (target === "pdf") {
          const { rel } = await resolveDocPath(root, file);
          const artifacts = await texRuntime.compiler.resolveArtifacts(root, rel, optStr(body.rootFile));
          if (!artifacts.pdfPath) {
            throw new ServiceError("尚未编译出可用的 PDF 文件", 404, "PDF_NOT_FOUND");
          }
          targetPath = artifacts.pdfPath;
        } else {
          const { abs, rel } = await resolveDocPath(root, file);
          try {
            const st = await stat(abs);
            if (!st.isFile()) throw new ServiceError(`not a file: ${rel}`, 404, "FILE_NOT_FOUND");
          } catch (err) {
            if (err instanceof ServiceError) throw err;
            throw new ServiceError(`file not found: ${rel}`, 404, "FILE_NOT_FOUND");
          }
          targetPath = abs;
        }

        await executeReveal(targetPath, action);
        return { revealed: true, action, target, path: targetPath };
      },
    },
  ];
}
