/**
 * dsh-doc-studio Host half — loaded lazily from plugin.js.
 *
 * Registers the same-origin routes (REST + 6s-rotating SSE), the four atomic comment tools,
 * the bundled skill and the DocSyncEngine lifecycle.
 * All signatures follow docs/STEP0-HOST-CONTRACT.md (upstream deepseek-harness @ 841f76d).
 */
import { fileURLToPath } from "node:url";
import type { Context } from "@deepseek-ai/cordis";
import { CommentService, DocSyncEngine, PLUGIN_NAME, CORE_VERSION, agentWorkdir, createCommentTools, toDshTool, validateTools } from "@dsh-doc-studio/core";
import { registerRoutes } from "./routes.js";
import { createTexRuntime } from "./tex-routes.js";
import { createInlineClient, type LlmBridgeConfig, listInlineModels, streamInlineEdit } from "./llm-bridge.js";
import { SKILL_NAME, registerSkill } from "./skill.js";

export { PLUGIN_NAME, SKILL_NAME };

export const name = PLUGIN_NAME;
// `llm` and `agentDefaultModel` are deliberately not injected: this Cordis build has no optional
// `inject`, so the Cmd+K bridge reads them with ctx.get() and falls back to BYOK without them.
export const inject = ["connection", "tools", "skills"];

export interface HostConfig {
  /** Fallback workspace for calls that omit `workdir` (tools fall back to the Agent's cwd first). */
  workdir?: string;
  /** SSE rotation period in ms; default 6000 (tests use a short period). */
  eventsRotationMs?: number;
  /** Preferred low-latency model for Cmd+K. */
  inlineEdit?: { provider?: string; model?: string };
  /** Optional BYOK fallback; apiKey may come from DSH_SECRET_DOC_STUDIO_API_KEY. */
  byok?: LlmBridgeConfig["byok"];
}

/** Absolute path of the bundled SKILL.md, resolved from this module (works from dist/host too). */
export const SKILL_FILE: string = fileURLToPath(new URL("../../skills/doc-review/SKILL.md", import.meta.url));

export async function apply(ctx: Context, config: HostConfig = {}): Promise<void> {
  const service = new CommentService({ defaultWorkdir: config.workdir });
  const sync = new DocSyncEngine();
  service.attachSync(sync);
  const tex = createTexRuntime();

  // 0) Every watcher, timer, active TeX build and listener dies with the plugin fiber.
  ctx.effect(() => () => {
    service.watchlist.dispose();
    tex.dispose();
    sync.dispose();
  }, "dsh-doc-studio: sync & tex runtime");

  // 1) /api/doc-studio/* exact Fetch routes (REST + events SSE + LaTeX PDF/SyncTeX).
  registerRoutes(ctx, service, {
    ...(config.eventsRotationMs !== undefined ? { eventsRotationMs: config.eventsRotationMs } : {}),
    inlineEdit: async (request, signal) => streamInlineEdit(await createInlineClient(ctx, config, request), request, signal),
    inlineModels: () => listInlineModels(ctx, config),
    tex,
  });

  // 2) The four atomic tools — identical definitions to the stdio MCP server.
  const tools = createCommentTools(service);
  validateTools(tools);
  ctx.effect(() => {
    const disposers = tools.map((tool) => ctx.tools.register(toDshTool(tool, { workdirOf: agentWorkdir })));
    return () => {
      for (const dispose of disposers) dispose();
    };
  }, "dsh-doc-studio: comment tools");

  // 3) Bundled doc-review skill (synchronous registration inside apply).
  registerSkill(ctx, SKILL_FILE);

  ctx.logger(PLUGIN_NAME).info(`host ready (core ${CORE_VERSION})`);
}

export default { name, inject, apply };
