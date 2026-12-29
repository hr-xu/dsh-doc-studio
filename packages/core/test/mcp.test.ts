import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const repo = join(__dirname, "..", "..", "..");
const tsc = join(repo, "node_modules", "typescript", "bin", "tsc");

async function buildCore(): Promise<void> {
  execFileSync(process.execPath, [tsc, "-p", join(repo, "packages", "core", "tsconfig.build.json")], { cwd: repo, stdio: "ignore" });
}

interface Rpc { jsonrpc: "2.0"; id?: number; method: string; params?: unknown }

/** Drive the stdio MCP server one request at a time; resolves with every response and the stderr output. */
async function mcpSession(args: string[], requests: Rpc[]): Promise<{ responses: Array<Record<string, any>>; stderr: string }> {
  const child = spawn(process.execPath, [join(repo, "bin", "dsh-doc-studio-mcp.mjs"), ...args], { stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  const responses: Array<Record<string, any>> = [];
  const waiters: Array<(message: Record<string, any>) => void> = [];
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    let newline = stdout.indexOf("\n");
    while (newline !== -1) {
      const line = stdout.slice(0, newline).trim();
      stdout = stdout.slice(newline + 1);
      const message = line ? JSON.parse(line) : undefined;
      if (message) {
        responses.push(message);
        waiters.shift()?.(message);
      }
      newline = stdout.indexOf("\n");
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  for (const request of requests) {
    if (request.id === undefined) {
      child.stdin.write(`${JSON.stringify(request)}\n`);
      continue;
    }
    const reply = new Promise<Record<string, any>>((resolve) => waiters.push(resolve));
    child.stdin.write(`${JSON.stringify(request)}\n`);
    await reply;
  }
  child.stdin.end();
  await new Promise<void>((resolve) => child.on("close", () => resolve()));
  return { responses, stderr };
}

describe("stdio MCP server (bin/dsh-doc-studio-mcp.mjs)", () => {
  let workdir: string;
  const guide = "# Guide\n\nInstall the package with pnpm.\n\n## Usage\n\nRun the binary.\n";

  beforeAll(async () => {
    await buildCore();
    workdir = await mkdtemp(join(tmpdir(), "ds-mcp-"));
    await writeFile(join(workdir, "guide.md"), guide);
  }, 120_000);
  afterAll(async () => {
    await rm(workdir, { recursive: true, force: true });
  });

  it("handshakes, lists flat tools and runs a full call loop with pure JSON-RPC stdout", async () => {
    const { responses, stderr } = await mcpSession(["--workdir", workdir], [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "comments_add", arguments: { file: "guide.md", quote: "Install the package", body: "mention the version", author: "claude-code" } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "comments_list", arguments: { includeContext: true } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "comments_reply", arguments: { file: "guide.md", threadId: "c_unknown", body: "x" } } },
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "no_such_tool", arguments: {} } },
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "comments_add", arguments: { file: "guide.md" } } },
    ]);

    expect(responses.map((r) => r.id)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(responses[0]!.result.serverInfo).toEqual({ name: "dsh-doc-studio", version: "0.1.0" });

    const tools = responses[1]!.result.tools as Array<{ name: string; inputSchema: Record<string, unknown> }>;
    expect(tools.map((t) => t.name)).toEqual([
      "comments_list",
      "marks_list",
      "comments_reply",
      "comments_resolve",
      "comments_add",
      "doc_history_list",
      "doc_history_read",
      "doc_history_edit_pairs",
      "open_review_studio",
    ]);
    const serialized = JSON.stringify(tools);
    for (const keyword of ["$ref", "anyOf", "oneOf"]) expect(serialized).not.toContain(keyword);
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }

    const added = JSON.parse(responses[2]!.result.content[0].text);
    expect(added.thread).toMatchObject({ status: "open", orphaned: false, currentStartLine: 3 });
    expect(added.storageMode).toBe("sidecar");

    const listed = JSON.parse(responses[3]!.result.content[0].text);
    expect(listed.total).toBe(1);
    expect(listed.files[0].threads[0]).toMatchObject({ threadId: added.thread.threadId, exact: "Install the package" });
    expect(listed.files[0].threads[0].messages[0]).toMatchObject({ author: "claude-code", role: "agent" });
    expect(listed.files[0].threads[0].context).toContain("pnpm");

    expect(responses[4]!.result.isError).toBe(true);
    expect(responses[4]!.result.content[0].text).toMatch(/not found/);
    expect(responses[5]!.result.isError).toBe(true);
    expect(responses[5]!.result.content[0].text).toMatch(/unknown tool/);
    expect(responses[6]!.result.isError).toBe(true);
    expect(responses[6]!.result.content[0].text).toMatch(/invalid arguments/);

    // The sidecar landed on disk and the document is untouched.
    const sidecar = JSON.parse(await readFile(join(workdir, ".ds-comments", "guide.md.json"), "utf8"));
    expect(sidecar.threads[0].messages[0].author).toBe("claude-code");
    expect(await readFile(join(workdir, "guide.md"), "utf8")).toBe(guide);
    // Nothing but JSON-RPC ever reached stdout; diagnostics only go to stderr.
    expect(stderr).toMatch(/^\[dsh-doc-studio-mcp\] /);
    expect(stderr).not.toMatch(/jsonrpc/);
  }, 30_000);
});
