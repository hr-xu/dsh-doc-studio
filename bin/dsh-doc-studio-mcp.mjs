#!/usr/bin/env node
// dsh-doc-studio MCP — zero-noise stdio entry for Codex / Claude Code / Cursor / external Agents.
// Exposes the 8 core review tools + `open_review_studio` (lazy local browser workbench).
// stdout carries JSON-RPC only; every diagnostic goes to stderr.
// Usage: dsh-doc-studio-mcp [--workdir <dir>]   (default: process.cwd())
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { existsSync } from "node:fs";

const here = dirname(fileURLToPath(import.meta.url));
const standaloneEntry = resolve(here, "../dist/standalone/index.js");
const bundledEntry = resolve(here, "../dist/mcp/index.js");
const devEntry = resolve(here, "../packages/core/dist/index.js");

if (process.argv.includes("--version") || process.argv.includes("-v")) {
  process.stdout.write("0.1.0\n");
  process.exit(0);
}

const args = process.argv.slice(2);
let workdir;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--workdir" && args[i + 1]) workdir = resolve(args[++i]);
  else if (args[i].startsWith("--workdir=")) workdir = resolve(args[i].slice("--workdir=".length));
}

const log = (message) => process.stderr.write(`[dsh-doc-studio-mcp] ${message}\n`);

if (existsSync(standaloneEntry)) {
  const { runStandaloneMcpStdio } = await import(standaloneEntry);
  await runStandaloneMcpStdio({ workdir, log });
} else {
  const coreEntry = existsSync(bundledEntry) ? bundledEntry : devEntry;
  if (!existsSync(coreEntry)) {
    process.stderr.write(`dsh-doc-studio-mcp: build missing at ${coreEntry}; run \`pnpm build\`\n`);
    process.exit(1);
  }
  const { runStdio } = await import(coreEntry);
  await runStdio({ workdir, log });
}
