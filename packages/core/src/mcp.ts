/**
 * Standalone stdio MCP server (zero stdout noise). Shares the exact tool definitions with the
 * DSH Host registration; the low-level `Server` is used so the flat JSON Schema is sent verbatim.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { CommentService } from "./comments/service.js";
import { PathError } from "./paths.js";
import { createCommentTools, toMcpTool, ToolInputError, validateTools } from "./tools.js";
import { CORE_VERSION, PLUGIN_NAME } from "./comments/schema.js";

export interface McpServerOptions {
  /** Default workspace; the MCP host's cwd is the usual choice. */
  workdir?: string;
  /** Diagnostics sink; stderr only. */
  log?: (message: string) => void;
}

export interface DocStudioMcp {
  server: Server;
  service: CommentService;
  tools: ReturnType<typeof createCommentTools>;
}

export function createDocStudioMcpServer(options: McpServerOptions = {}): DocStudioMcp {
  const service = new CommentService({ defaultWorkdir: options.workdir ?? process.cwd() });
  const tools = createCommentTools(service);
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

/** Serve over stdio until the client closes stdin. Resolves when the transport ends. */
export async function runStdio(options: McpServerOptions = {}): Promise<void> {
  const { server } = createDocStudioMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  await new Promise<void>((resolve) => {
    transport.onclose = () => resolve();
    process.stdin.on("end", () => resolve());
  });
  await server.close().catch(() => {});
}
