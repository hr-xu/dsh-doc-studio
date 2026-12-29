/**
 * Unified CLI for Doc Studio (Standalone Web Workbench + MCP Server + Agent setup helper).
 *
 * Subcommands:
 *   doc-studio [file-or-dir] [--port <n>] [--workdir <dir>] [--no-open]
 *   doc-studio mcp [--workdir <dir>]
 *   doc-studio setup [codex|claude|cursor]
 */
import { stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CORE_VERSION, resolveDocPath, resolveWorkdir } from "@dsh-doc-studio/core";
import { runStandaloneMcpStdio } from "./mcp.js";
import { openLocalBrowser } from "./open-browser.js";
import { startStandaloneServer } from "./server.js";

function bundledSkillPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return here.endsWith("standalone") ? resolve(here, "../../skills/doc-review/SKILL.md") : resolve(here, "../../skills/doc-review/SKILL.md");
}

export function formatSetupGuide(target?: string): string {
  const skillPath = bundledSkillPath();
  const normalized = (target ?? "all").trim().toLowerCase();
  const sections: string[] = [];

  if (normalized === "all" || normalized === "codex") {
    sections.push(
      [
        "## Codex CLI (~/.codex/config.toml)",
        "",
        "[mcp_servers.doc_studio]",
        'command = "npx"',
        'args = ["-y", "--package", "dsh-doc-studio", "dsh-doc-studio-mcp"]',
        "",
        "# Or if installed globally / locally:",
        '# command = "dsh-doc-studio-mcp"',
      ].join("\n"),
    );
  }

  if (normalized === "all" || normalized === "claude" || normalized === "claude-code") {
    sections.push(
      [
        "## Claude Code",
        "",
        "claude mcp add doc-studio -- npx -y --package dsh-doc-studio dsh-doc-studio-mcp",
      ].join("\n"),
    );
  }

  if (normalized === "all" || normalized === "cursor") {
    sections.push(
      [
        "## Cursor (.cursor/mcp.json)",
        "",
        "{",
        '  "mcpServers": {',
        '    "doc-studio": {',
        '      "command": "npx",',
        '      "args": ["-y", "--package", "dsh-doc-studio", "dsh-doc-studio-mcp"]',
        "    }",
        "  }",
        "}",
      ].join("\n"),
    );
  }

  sections.push(
    [
      "## Review Skill (optional, recommended)",
      `Skill file: ${skillPath}`,
      "Tip: once connected, just tell your AI: \"Open <file> in Doc Studio for review\" — it calls `open_review_studio` and launches your browser automatically.",
    ].join("\n"),
  );

  return sections.join("\n\n") + "\n";
}

function formatHelp(): string {
  return [
    "Doc Studio — local review, annotation & red/green diff workbench for Markdown & LaTeX",
    "",
    "Usage:",
    "  doc-studio [path] [--port <n>] [--workdir <dir>] [--no-open]",
    "      Start a local browser workbench for a file or workspace directory.",
    "  doc-studio mcp [--workdir <dir>]",
    "      Run the stdio MCP server (8 review tools + open_review_studio).",
    "  doc-studio setup [codex|claude|cursor]",
    "      Print ready-to-paste MCP configuration for external AI agents.",
    "  doc-studio --version | --help",
    "",
    "Optional BYOK Cmd+K environment variables:",
    "  DOC_STUDIO_API_KEY (or OPENAI_API_KEY), DOC_STUDIO_BASE_URL, DOC_STUDIO_MODEL",
    "",
  ].join("\n");
}

function parseFlagValue(args: string[], i: number, name: string): { value: string; nextIndex: number } {
  const arg = args[i]!;
  if (arg.startsWith(`${name}=`)) return { value: arg.slice(name.length + 1), nextIndex: i };
  const next = args[i + 1];
  if (!next) throw new Error(`missing value for ${name}`);
  return { value: next, nextIndex: i + 1 };
}

export async function runCli(argv: string[]): Promise<void> {
  const args = [...argv];
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(formatHelp());
    return;
  }
  if (args.includes("--version") || args.includes("-v")) {
    process.stdout.write(`${CORE_VERSION}\n`);
    return;
  }

  const cmd = args[0];
  if (cmd === "setup") {
    process.stdout.write(formatSetupGuide(args[1]));
    return;
  }

  if (cmd === "mcp") {
    let workdir: string | undefined;
    for (let i = 1; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--workdir" || a.startsWith("--workdir=")) {
        const parsed = parseFlagValue(args, i, "--workdir");
        workdir = resolve(parsed.value);
        i = parsed.nextIndex;
      }
    }
    await runStandaloneMcpStdio({
      workdir,
      log: (msg) => process.stderr.write(`[doc-studio-mcp] ${msg}\n`),
    });
    return;
  }

  // Default command: open local browser workbench for [path] (default: cwd)
  let targetArg: string | undefined;
  let explicitWorkdir: string | undefined;
  let port = 0;
  let openBrowser = true;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--no-open") {
      openBrowser = false;
    } else if (a === "--port" || a.startsWith("--port=")) {
      const parsed = parseFlagValue(args, i, "--port");
      port = Number(parsed.value);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error(`invalid --port: ${parsed.value}`);
      }
      i = parsed.nextIndex;
    } else if (a === "--workdir" || a.startsWith("--workdir=")) {
      const parsed = parseFlagValue(args, i, "--workdir");
      explicitWorkdir = resolve(parsed.value);
      i = parsed.nextIndex;
    } else if (!a.startsWith("-") && !targetArg) {
      targetArg = a;
    }
  }

  let workdir: string;
  let initialFile: string | undefined;

  if (targetArg) {
    const absTarget = resolve(targetArg);
    let info;
    try {
      info = await stat(absTarget);
    } catch {
      throw new Error(`path not found: ${absTarget}`);
    }
    if (info.isDirectory()) {
      workdir = await resolveWorkdir(explicitWorkdir ?? absTarget);
    } else {
      workdir = await resolveWorkdir(explicitWorkdir ?? dirname(absTarget));
      initialFile = (await resolveDocPath(workdir, absTarget)).rel;
    }
  } else {
    workdir = await resolveWorkdir(explicitWorkdir ?? process.cwd());
  }

  const srv = await startStandaloneServer({
    workdir,
    port,
    log: (msg) => process.stderr.write(`[doc-studio] ${msg}\n`),
  });
  const url = srv.authUrl({ ...(initialFile ? { file: initialFile } : {}) });

  process.stdout.write(`Doc Studio running\n`);
  process.stdout.write(`  Workdir: ${srv.workdir}\n`);
  if (initialFile) process.stdout.write(`  File:    ${initialFile}\n`);
  process.stdout.write(`  URL:     ${url}\n`);
  process.stdout.write(`  Press Ctrl+C to stop.\n`);

  if (openBrowser) {
    const opened = await openLocalBrowser(url);
    if (!opened) {
      process.stderr.write(`[doc-studio] could not open browser automatically; open the URL above manually.\n`);
    }
  }

  await new Promise<void>((resolveStop) => {
    const stop = () => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolveStop();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  await srv.close();
}
