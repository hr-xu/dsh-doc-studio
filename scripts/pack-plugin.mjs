#!/usr/bin/env node
/**
 * Assemble a clean, self-contained DSH plugin release directory & tarball under `release/`:
 *  - `release/dsh-doc-studio/` (8 runtime files only — zero node_modules / .pnpm-store / dev files,
 *    staying ~250x below DSH's 2000-file plugin directory content hash limit)
 *  - `release/dsh-doc-studio-<version>.tgz` (standard npm `package/` tarball)
 */
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const rawPkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

const REQUIRED_FILES = [
  "plugin.js",
  "client.js",
  "cordis.patch.yml",
  "dist/host/index.js",
  "dist/mcp/index.js",
  "dist/standalone/index.js",
  "dist/web/index.html",
  "dist/web/app.js",
  "dist/web/app.css",
  "dist/web/favicon.svg",
  "dist/tex/pdf.worker.min.mjs",
  "bin/doc-studio.mjs",
  "bin/dsh-doc-studio-mcp.mjs",
  "skills/doc-review/SKILL.md",
  "README.md",
  "LICENSE",
];

for (const rel of REQUIRED_FILES) {
  if (!existsSync(join(ROOT, rel))) {
    console.error(`[pack-plugin] missing required artifact: ${rel} (run build first)`);
    process.exit(1);
  }
}

const releaseRoot = join(ROOT, "release");
const stageDir = join(releaseRoot, "dsh-doc-studio");
const tarStageRoot = join(releaseRoot, ".tar-stage");
const tarPkgDir = join(tarStageRoot, "package");

// Update stageDir in-place (preserving its directory inode for DSH `link:` installs)
// while rebuilding the temporary tarball staging tree cleanly.
rmSync(tarStageRoot, { recursive: true, force: true });
mkdirSync(stageDir, { recursive: true });
mkdirSync(tarPkgDir, { recursive: true });

// Minimal runtime-only package.json (no devDependencies, no workspace scripts).
const releasePkg = {
  name: rawPkg.name,
  version: rawPkg.version,
  private: false,
  description: rawPkg.description,
  type: rawPkg.type,
  license: rawPkg.license,
  ...(rawPkg.repository ? { repository: rawPkg.repository } : {}),
  ...(rawPkg.homepage ? { homepage: rawPkg.homepage } : {}),
  ...(rawPkg.bugs ? { bugs: rawPkg.bugs } : {}),
  ...(rawPkg.keywords ? { keywords: rawPkg.keywords } : {}),
  main: rawPkg.main,
  exports: rawPkg.exports,
  bin: {
    "doc-studio": "bin/doc-studio.mjs",
    "dsh-doc-studio-mcp": "bin/dsh-doc-studio-mcp.mjs",
  },
  files: [
    "plugin.js",
    "client.js",
    "cordis.patch.yml",
    "dist",
    "bin",
    "skills",
    "README.md",
    "LICENSE",
  ],
  dsh: rawPkg.dsh,
  peerDependencies: rawPkg.peerDependencies,
};

for (const target of [stageDir, tarPkgDir]) {
  writeFileSync(join(target, "package.json"), `${JSON.stringify(releasePkg, null, 2)}\n`, "utf8");
  for (const rel of REQUIRED_FILES) {
    const dest = join(target, rel);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(ROOT, rel), dest);
  }
  chmodSync(join(target, "bin/doc-studio.mjs"), 0o755);
  chmodSync(join(target, "bin/dsh-doc-studio-mcp.mjs"), 0o755);
}

const tgzName = `${rawPkg.name}-${rawPkg.version}.tgz`;
const tgzPath = join(releaseRoot, tgzName);
const latestTgzPath = join(releaseRoot, `${rawPkg.name}-latest.tgz`);
execFileSync("tar", ["-czf", tgzPath, "-C", tarStageRoot, "package"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
copyFileSync(tgzPath, latestTgzPath);
rmSync(tarStageRoot, { recursive: true, force: true });

const totalBytes = ["package.json", ...REQUIRED_FILES]
  .map((rel) => statSync(join(stageDir, rel)).size)
  .reduce((a, b) => a + b, 0);
const tgzBytes = statSync(tgzPath).size;

console.log(`[pack-plugin] clean plugin directory: ${stageDir}`);
console.log(`  files: ${REQUIRED_FILES.length + 1} (DSH limit: 2000)`);
console.log(`  uncompressed: ${(totalBytes / 1024 / 1024).toFixed(2)} MB`);
console.log(`[pack-plugin] tarball: ${tgzPath} (${(tgzBytes / 1024 / 1024).toFixed(2)} MB)`);
