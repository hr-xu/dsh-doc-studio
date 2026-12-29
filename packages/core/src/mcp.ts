/**
 * Standalone stdio MCP server (zero stdout noise). Shares the exact tool definitions with the
 * DSH Host registration; the low-level `Server` is used so the flat JSON Schema is sent verbatim.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { CommentService } from "./comments/service.js";
import { PathError } from "./paths.js";
import { createCommentTools, toMcpTool, ToolInputError, validateTools, type DocTool } from "./tools.js";
import { CORE_VERSION, PLUGIN_NAME } from "./comments/schema.js";

export interface McpServerOptions {
  /** Default workspace; the MCP host's cwd is the usual choice. */
  workdir?: string;
  /** Reuse an existing CommentService (e.g. shared with an in-process standalone HTTP server). */
  service?: CommentService;
  /** Additional MCP-only tools (e.g. `open_review_studio`) appended after the 8 core review tools. */
  extraTools?: DocTool[];
  /** Diagnostics sink; stderr only. */
  log?: (message: string) => void;
}

export interface DocStudioMcp {
  server: Server;
  service: CommentService;
  tools: DocTool[];
}

export function createDocStudioMcpServer(options: McpServerOptions = {}): DocStudioMcp {
  const service = options.service ?? new CommentService({ defaultWorkdir: options.workdir ?? process.cwd() });
  const tools: DocTool[] = [...createCommentTools(service), ...(options.extraTools ?? [])];
  validateTools(tools);
  const server = new Server({ name: PLUGIN_NAME, version: CORE_VERSION }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map(toMcpTool),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = tools.find((t) => t.name === request.params.name);
    if (!tool) {
      return {
        content: [{ type: "text", text: `unknown tool: ${request.params.name}` }],
        isError: true,
      };
    }
    try {
      const value = await tool.execute((request.params.arguments ?? {}) as Record<string, unknown>);
      return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
    } catch (error) {
      const message = error instanceof ToolInputError || error instanceof PathError
        ? error.message
        : `tool ${tool.name} failed: ${String((error as Error)?.message ?? error)}`;
      options.log?.(message);
      return { content: [{ type: "text", text: message }], isError: true };
    }
  });

  return { server, service, tools };
}

/** Serve an existing MCP Server over stdio until stdin closes or SIGINT/SIGTERM arrives. */
export async function serveStdioServer(server: Server): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      process.off("SIGINT", finish);
      process.off("SIGTERM", finish);
      resolve();
    };
    transport.onclose = finish;
    process.stdin.once("end", finish);
    process.once("SIGINT", finish);
    process.once("SIGTERM", finish);
  });
  await server.close().catch(() => {});
}

/** Serve over stdio until the client closes stdin. Resolves when the transport ends. */
export async function runStdio(options: McpServerOptions = {}): Promise<void> {
  const { server } = createDocStudioMcpServer(options);
  await serveStdioServer(server);
}
