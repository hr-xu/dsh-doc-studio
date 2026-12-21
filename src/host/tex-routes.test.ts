import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { detectToolchains } from "../../packages/core/src/tex/compiler.js";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const hostBundle = join(repo, "dist", "host", "index.js");

interface RegisteredRoute {
  path: string;
  methods: readonly string[];
  fetch: (req: Request) => Promise<Response>;
}

describe("Host /api/doc-studio/tex/* routes (bundled dist/host/index.js)", () => {
  const routes = new Map<string, RegisteredRoute>();
  const disposers: Array<() => void> = [];
  let workdir = "";

  beforeAll(async () => {
    execFileSync("node", ["src/host/build.mjs"], { cwd: repo, stdio: "pipe" });
    workdir = await mkdtemp(join(tmpdir(), "ds-host-tex-"));
    await mkdir(join(workdir, "sections"), { recursive: true });
    await writeFile(
      join(workdir, "sections", "method.tex"),
      "\\section{Method}\nOur \\textbf{lightweight pipeline} compiles cleanly without workspace clutter.\n",
    );
    await writeFile(
      join(workdir, "main.tex"),
      "\\documentclass{article}\n\\begin{document}\n\\input{sections/method}\n\\end{document}\n",
    );

    const mod = (await import(pathToFileURL(hostBundle).href)) as {
      apply: (ctx: unknown, config: { workdir: string }) => Promise<void>;
    };
    const fakeCtx = {
      connection: {
        fetch: {
          register(route: RegisteredRoute) {
            for (const m of route.methods) routes.set(`${m} ${route.path}`, route);
            return async () => {};
          },
        },
      },
      tools: { register: () => () => {} },
      skills: { register: () => () => {}, registerProvider: () => () => {} },
      effect(fn: () => () => void) {
        const d = fn();
        disposers.push(d);
        return d;
      },
      logger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
      get: () => undefined,
    };
    await mod.apply(fakeCtx, { workdir });
  }, 30_000);

  afterAll(async () => {
    for (const d of disposers) d();
    if (workdir) await rm(workdir, { recursive: true, force: true });
  });

  async function call(method: "GET" | "POST", path: string, body?: unknown, headers?: Record<string, string>) {
    const [pathname] = path.split("?");
    const route = routes.get(`${method} /api/doc-studio${pathname}`);
    if (!route) throw new Error(`Route not registered: ${method} /api/doc-studio${pathname}`);
    const req = new Request(`http://localhost/api/doc-studio${path}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return route.fetch(req);
  }

  it("serves pdf-worker.mjs, inspects multi-file project, compiles PDF, resolves SyncTeX and aggregates project annotations", async () => {
    // 1. pdf-worker.mjs
    const workerRes = await call("GET", "/tex/pdf-worker.mjs");
    expect(workerRes.status).toBe(200);
    expect(workerRes.headers.get("content-type")).toContain("text/javascript");
    expect((await workerRes.arrayBuffer()).byteLength).toBeGreaterThan(100_000);

    // 2. project inspection
    const projRes = await call("GET", `/tex/project?workdir=${encodeURIComponent(workdir)}&file=${encodeURIComponent("sections/method.tex")}`);
    expect(projRes.status).toBe(200);
    const proj = (await projRes.json()) as { ok: boolean; rootFile: string; projectFiles: string[]; detectedEngine: string };
    expect(proj.ok).toBe(true);
    expect(proj.rootFile).toBe("main.tex");
    expect(proj.projectFiles).toEqual(["main.tex", "sections/method.tex"]);
    expect(proj.detectedEngine).toBe("pdflatex");

    const tc = await detectToolchains();
    if (!tc.latexmk || !tc.pdflatex) return;

    // 3. compile
    const compileRes = await call("POST", "/tex/compile", { workdir, file: "sections/method.tex" });
    expect(compileRes.status).toBe(200);
    const compiled = (await compileRes.json()) as { ok: boolean; compiled: boolean; hasPdf: boolean; synctexReady: boolean };
    expect(compiled.ok).toBe(true);
    expect(compiled.compiled).toBe(true);
    expect(compiled.hasPdf).toBe(true);
    expect(compiled.synctexReady).toBe(true);

    // 4. PDF binary + ETag 304
    const pdfPath = `/tex/pdf?workdir=${encodeURIComponent(workdir)}&file=${encodeURIComponent("sections/method.tex")}`;
    const pdfRes = await call("GET", pdfPath);
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get("content-type")).toBe("application/pdf");
    const etag = pdfRes.headers.get("etag")!;
    expect(etag).toBeTruthy();
    const bytes = new Uint8Array(await pdfRes.arrayBuffer());
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");

    const notMod = await call("GET", pdfPath, undefined, { "if-none-match": etag });
    expect(notMod.status).toBe(304);

    // 5. forward + inverse SyncTeX
    const fwdRes = await call("POST", "/tex/synctex/forward", {
      workdir,
      file: "sections/method.tex",
      targets: [{ file: "sections/method.tex", startLine: 2 }],
    });
    const fwd = (await fwdRes.json()) as { synctexReady: boolean; hits: Array<Array<{ page: number; rects: Array<{ x: number; y: number; w: number; h: number }> }>> };
    expect(fwd.synctexReady).toBe(true);
    const box = fwd.hits[0]?.[0]?.rects[0];
    expect(box).toBeTruthy();

    const invRes = await call("POST", "/tex/synctex/inverse", {
      workdir,
      file: "sections/method.tex",
      page: 1,
      x: box!.x + box!.w / 2,
      y: box!.y + box!.h / 2,
      rect: box,
      selectedText: "lightweight pipeline",
      kind: "text",
    });
    const inv = (await invRes.json()) as { hit: { file: string; line: number; anchor?: { exact: string; pdfHint?: { page: number } } } };
    expect(inv.hit.file).toBe("sections/method.tex");
    expect(inv.hit.anchor?.exact).toContain("lightweight pipeline");
    expect(inv.hit.anchor?.pdfHint?.page).toBe(1);

    // 6. add comment to child file, then verify project-wide annotations aggregates it from main.tex
    const addRes = await call("POST", "/comments/add", {
      workdir,
      file: "sections/method.tex",
      scope: "selection",
      anchor: inv.hit.anchor,
      body: "Verify incremental recompile latency.",
    });
    expect(addRes.status).toBe(200);

    const annRes = await call("POST", "/tex/project-annotations", { workdir, file: "main.tex" });
    const ann = (await annRes.json()) as { projectFiles: string[]; threads: Array<{ file: string }> };
    expect(ann.projectFiles).toEqual(["main.tex", "sections/method.tex"]);
    expect(ann.threads).toHaveLength(1);
    expect(ann.threads[0]!.file).toBe("sections/method.tex");

    // 7. cancel endpoint cleanly handles idle / active compile cancellation
    const cancelRes = await call("POST", "/tex/cancel", { workdir, file: "main.tex" });
    expect(cancelRes.status).toBe(200);
    expect(await cancelRes.json()).toMatchObject({ ok: true, cancelled: false });

    // 7. P0-10: reject oversized target batch and invalid line numbers
    const tooMany = Array.from({ length: 201 }, () => ({ file: "sections/method.tex", startLine: 1 }));
    const tooManyRes = await call("POST", "/tex/synctex/forward", { workdir, file: "main.tex", targets: tooMany });
    expect(tooManyRes.status).toBe(400);

    const badLineRes = await call("POST", "/tex/synctex/forward", {
      workdir,
      file: "main.tex",
      targets: [{ file: "sections/method.tex", startLine: 0 }],
    });
    expect(badLineRes.status).toBe(200);
    const badLineBody = (await badLineRes.json()) as { hits: unknown[][] };
    expect(badLineBody.hits).toEqual([[]]);
  }, 30_000);
});
