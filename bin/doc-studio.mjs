#!/usr/bin/env node
// Doc Studio CLI — local browser workbench + stdio MCP + Agent setup helper.
// Usage:
//   doc-studio [file-or-dir] [--port <n>] [--workdir <dir>] [--no-open]
//   doc-studio mcp [--workdir <dir>]
//   doc-studio setup [codex|claude|cursor]
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const entry = resolve(here, "../dist/standalone/index.js");

if (!existsSync(entry)) {
  process.stderr.write(`doc-studio: standalone build missing at ${entry}; run \`pnpm build\`\n`);
  process.exit(1);
}

const { runCli } = await import(entry);
try {
  await runCli(process.argv.slice(2));
} catch (err) {
  process.stderr.write(`doc-studio: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
