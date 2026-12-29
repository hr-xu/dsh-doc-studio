/**
 * Standalone stdio MCP server with lazy in-process browser workbench (`open_review_studio`).
 *
 * - Shares ONE `CommentService` + `DocSyncEngine` between the MCP tools and the local
 *   HTTP server so Agent replies and disk edits stream to the browser immediately via SSE.
 * - Keeps stdout 100% pure JSON-RPC; all diagnostics go to stderr.
 * - Shuts down the local HTTP server and file watchers cleanly when the MCP session ends.
 */
import { stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import {
  CommentService,
  createDocStudioMcpServer,
  DocSyncEngine,
  isInside,
  resolveDocPath,
  resolveWorkdir,
  serveStdioServer,
  ToolInputError,
  type DocStudioMcp,
  type DocTool,
} from "@dsh-doc-studio/core";
import { startStandaloneServer, type StandaloneServerHandle, type StandaloneServerOptions } from "./server.js";
import { openLocalBrowser, type BrowserOpener } from "./open-browser.js";

export interface StandaloneMcpOptions {
  workdir?: string;
  webDir?: string;
  port?: number;
  eventsRotationMs?: number;
  byok?: StandaloneServerOptions["byok"];
  openBrowser?: BrowserOpener;
  log?: (message: string) => void;
}

export interface StandaloneMcpHandle extends DocStudioMcp {
  getServer(): StandaloneServerHandle | null;
  dispose(): Promise<void>;
}

export function createStandaloneMcp(options: StandaloneMcpOptions = {}): StandaloneMcpHandle {
  const defaultWorkdir = options.workdir ?? process.cwd();
  const service = new CommentService({ defaultWorkdir });
  const sync = new DocSyncEngine();
  service.attachSync(sync);

  const opener = options.openBrowser ?? openLocalBrowser;
  let serverHandle: StandaloneServerHandle | null = null;
  let starting: Promise<StandaloneServerHandle> | null = null;
  let disposed = false;

  const ensureServer = async (seedWorkdir: string): Promise<StandaloneServerHandle> => {
    if (disposed) throw new Error("Doc Studio MCP session has closed");
    if (serverHandle) return serverHandle;
    if (!starting) {
      starting = startStandaloneServer({
        workdir: seedWorkdir,
        port: options.port ?? 0,
        webDir: options.webDir,
        service,
        eventsRotationMs: options.eventsRotationMs,
        byok: options.byok,
        log: options.log,
      })
        .then((handle) => {
          serverHandle = handle;
          options.log?.(`web workbench ready at ${handle.origin} (workdir=${handle.workdir})`);
          return handle;
        })
        .finally(() => {
          starting = null;
        });
    }
    return starting;
  };

  const openStudioTool: DocTool = {
    name: "open_review_studio",
    description:
      "Open the local Doc Studio browser workbench for a Markdown (.md/.markdown) or LaTeX (.tex) document (or workspace folder) so the human can read, highlight, annotate, and accept diffs. Starts a lightweight localhost server inside this MCP session and returns immediately without timing out.",
    parameters: {
      type: "object",
      properties: {
        file: {
          type: "string",
          description: "Optional workspace-relative or absolute path to a .md / .markdown / .tex file. Omit to open the workspace workbench.",
        },
        workdir: {
          type: "string",
          description: "Optional absolute workspace directory. Defaults to the MCP session workdir (or the parent directory when `file` is an absolute path outside the default workdir).",
        },
        openBrowser: {
          type: "boolean",
          description: "Whether to launch the system default browser automatically (default: true). Set false in headless environments.",
        },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        ok: { type: "boolean" },
        url: { type: "string" },
        workdir: { type: "string" },
        file: { type: "string" },
        browserOpened: { type: "boolean" },
        nextStep: { type: "string" },
      },
      required: ["ok", "url", "workdir", "browserOpened", "nextStep"],
      additionalProperties: false,
    },
    async execute(args) {
      const rawFile = typeof args.file === "string" ? args.file.trim() : "";
      const rawWorkdir = typeof args.workdir === "string" ? args.workdir.trim() : "";
      if (args.openBrowser !== undefined && typeof args.openBrowser !== "boolean") {
        throw new ToolInputError("openBrowser must be a boolean");
      }
      const shouldOpen = args.openBrowser !== false;

      let targetWorkdir: string;
      let targetFile: string | undefined;

      if (rawFile && isAbsolute(rawFile) && !rawWorkdir) {
        const absFile = resolve(rawFile);
        let fallbackRoot: string | null = null;
        try {
          fallbackRoot = await resolveWorkdir(defaultWorkdir);
        } catch {
          fallbackRoot = null;
        }
        if (fallbackRoot && isInside(fallbackRoot, absFile)) {
          targetWorkdir = fallbackRoot;
          const resolved = await resolveDocPath(targetWorkdir, absFile);
          targetFile = resolved.rel;
        } else {
          // Absolute file outside default workdir: check if it's a directory or a file.
          let isDir = false;
          try {
            isDir = (await stat(absFile)).isDirectory();
          } catch {
            isDir = false;
          }
          if (isDir) {
            targetWorkdir = await resolveWorkdir(absFile);
          } else {
            targetWorkdir = await resolveWorkdir(dirname(absFile));
            const resolved = await resolveDocPath(targetWorkdir, basename(absFile));
            targetFile = resolved.rel;
          }
        }
      } else {
        targetWorkdir = await resolveWorkdir(rawWorkdir || defaultWorkdir);
        if (rawFile) {
          const resolved = await resolveDocPath(targetWorkdir, rawFile);
          targetFile = resolved.rel;
        }
      }

      const srv = await ensureServer(targetWorkdir);
      const url = srv.authUrl({ workdir: targetWorkdir, ...(targetFile ? { file: targetFile } : {}) });
      const browserOpened = shouldOpen ? await opener(url) : false;

      return {
        ok: true,
        url,
        workdir: targetWorkdir,
        file: targetFile ?? null,
        browserOpened,
        nextStep:
          "Doc Studio is ready in the browser. Wait for the user to finish reviewing/annotating; once they reply, call comments_list / marks_list / doc_history_list to inspect their annotations and manual edits.",
      };
    },
  };

  const mcp = createDocStudioMcpServer({
    workdir: defaultWorkdir,
    service,
    extraTools: [openStudioTool],
    log: options.log,
  });

  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    if (starting) {
      const started = await starting.catch(() => null);
      if (started) await started.close().catch(() => {});
    }
    if (serverHandle) {
      await serverHandle.close().catch(() => {});
      serverHandle = null;
    }
    service.watchlist.dispose();
    sync.dispose();
    await mcp.server.close().catch(() => {});
  };

  return {
    ...mcp,
    getServer: () => serverHandle,
    dispose,
  };
}

/** Run the standalone stdio MCP server until stdin closes or SIGINT/SIGTERM arrives. */
export async function runStandaloneMcpStdio(options: StandaloneMcpOptions = {}): Promise<void> {
  const handle = createStandaloneMcp(options);
  try {
    await serveStdioServer(handle.server);
  } finally {
    await handle.dispose();
  }
}
