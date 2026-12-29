// Bundle the Host half (src/host/index.ts + @dsh-doc-studio/core and its runtime deps) into one
// ESM file: dist/host/index.js, loaded lazily by plugin.js. Run after `pnpm --filter @dsh-doc-studio/core build`.
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));

await build({
  entryPoints: [fileURLToPath(new URL("./index.ts", import.meta.url))],
  outfile: fileURLToPath(new URL("../../dist/host/index.js", import.meta.url)),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  minify: true,
  sourcemap: false,
  legalComments: "none",
  // A bundled CommonJS dependency may call require() for Node builtins, which ESM forbids.
  banner: { js: "import { createRequire as __dsCreateRequire } from 'node:module'; const require = __dsCreateRequire(import.meta.url);" },
  tsconfig: fileURLToPath(new URL("../../tsconfig.host.json", import.meta.url)),
  external: ["@deepseek-ai/*"],
  logLevel: "info",
});

await build({
  entryPoints: [fileURLToPath(new URL("../../packages/core/src/index.ts", import.meta.url))],
  outfile: fileURLToPath(new URL("../../dist/mcp/index.js", import.meta.url)),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  minify: true,
  sourcemap: false,
  legalComments: "none",
  banner: { js: "import { createRequire as __dsCreateRequire } from 'node:module'; const require = __dsCreateRequire(import.meta.url);" },
  tsconfig: fileURLToPath(new URL("../../packages/core/tsconfig.json", import.meta.url)),
  logLevel: "info",
});

await build({
  entryPoints: [fileURLToPath(new URL("../standalone/index.ts", import.meta.url))],
  outfile: fileURLToPath(new URL("../../dist/standalone/index.js", import.meta.url)),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  minify: true,
  sourcemap: false,
  legalComments: "none",
  banner: { js: "import { createRequire as __dsCreateRequire } from 'node:module'; const require = __dsCreateRequire(import.meta.url);" },
  tsconfig: fileURLToPath(new URL("../../tsconfig.host.json", import.meta.url)),
  external: ["@deepseek-ai/*"],
  logLevel: "info",
});

console.log(`[dsh-doc-studio] host + mcp + standalone bundles written (root: ${root})`);
