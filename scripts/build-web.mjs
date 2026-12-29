#!/usr/bin/env node
/**
 * Build the standalone browser web app → <repo>/dist/web/{index.html,app.js,app.css,favicon.svg}
 *
 * Self-contained bundle with React, CM6, KaTeX (woff2 fonts inlined), Mermaid, markdown-it,
 * and `@dsh-doc-studio/editor` — zero external CDN dependencies and zero DSH imports.
 */
import { build } from "esbuild";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = resolve(ROOT, "dist", "web");
const dev = process.argv.includes("--dev");

const workspaceAlias = {
  name: "workspace-alias",
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^@dsh-doc-studio\/editor(\/.*)?$/ }, (args) => {
      const sub = args.path.replace(/^@dsh-doc-studio\/editor\/?/, "");
      const target = sub ? resolve(ROOT, "packages/editor/src", `${sub}.ts`) : resolve(ROOT, "packages/editor/src/index.ts");
      return { path: target };
    });
  },
};

mkdirSync(OUT, { recursive: true });

// 1. CSS bundle (typography + playground theme fallback + KaTeX woff2 inlined)
const cssRes = await build({
  absWorkingDir: ROOT,
  entryPoints: ["src/web/styles.css"],
  outfile: resolve(OUT, "app.css"),
  bundle: true,
  minify: !dev,
  loader: { ".woff2": "dataurl", ".woff": "empty", ".ttf": "empty", ".svg": "dataurl", ".png": "dataurl" },
  logLevel: "silent",
});
void cssRes;

// 2. Browser JS bundle (includes React + editor; zero DSH externals)
await build({
  absWorkingDir: ROOT,
  entryPoints: ["src/web/main.tsx"],
  outfile: resolve(OUT, "app.js"),
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  jsx: "automatic",
  minify: !dev,
  sourcemap: dev,
  nodePaths: [resolve(ROOT, "packages/editor/node_modules")],
  define: {
    "process.env.NODE_ENV": JSON.stringify(dev ? "development" : "production"),
  },
  logLevel: "silent",
  plugins: [workspaceAlias],
});

// 3. Minimal HTML shell + SVG favicon
writeFileSync(
  resolve(OUT, "index.html"),
  `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Doc Studio</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <link rel="stylesheet" href="/app.css" />
</head>
<body>
  <div id="root"></div>
  <script type="module" src="/app.js"></script>
</body>
</html>
`,
);

writeFileSync(
  resolve(OUT, "favicon.svg"),
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none">
  <rect width="32" height="32" rx="7" fill="#1F2328"/>
  <path d="M9 10.5h14M9 16h10M9 21.5h7" stroke="#FFFFFF" stroke-width="2.2" stroke-linecap="round"/>
  <circle cx="22.5" cy="21.5" r="2.8" fill="#F4C430"/>
</svg>
`,
);

// 4. Ensure PDF.js worker is copied to dist/tex/pdf.worker.min.mjs for standalone `.tex` PDF review.
const workerCandidates = [
  resolve(ROOT, "node_modules/pdfjs-dist/build/pdf.worker.min.mjs"),
  resolve(ROOT, "packages/editor/node_modules/pdfjs-dist/build/pdf.worker.min.mjs"),
];
const workerSrc = workerCandidates.find((p) => existsSync(p));
if (workerSrc) {
  const texDir = resolve(ROOT, "dist", "tex");
  mkdirSync(texDir, { recursive: true });
  copyFileSync(workerSrc, resolve(texDir, "pdf.worker.min.mjs"));
}

console.log(`[build-web] standalone web app written → ${OUT}`);
