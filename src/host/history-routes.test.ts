import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const hostBundle = join(repo, "dist", "host", "index.js");

interface RegisteredRoute {
  path: string;
  methods: readonly string[];
  fetch: (req: Request) => Promise<Response>;
}

describe("Host /api/doc-studio/history/* & /file/reveal routes (bundled dist/host/index.js)", () => {
  const routes = new Map<string, RegisteredRoute>();
  const disposers: Array<() => void> = [];
  let workdir = "";

  beforeAll(async () => {
    execFileSync("node", ["src/host/build.mjs"], { cwd: repo, stdio: "pipe" });
    workdir = await realpath(await mkdtemp(join(tmpdir(), "ds-host-history-")));
    await writeFile(join(workdir, "paper.md"), "# Draft\nLine A\nLine B\n", "utf8");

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
      skills: { registerProvider: () => () => {} },
      effect(cb: () => () => void) {
        const d = cb();
        disposers.push(d);
        return d;
      },
      logger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
    };
    await mod.apply(fakeCtx, { workdir });
  });

  afterAll(async () => {
    for (const d of disposers) d();
    if (workdir) await rm(workdir, { recursive: true, force: true });
  });

  async function call(method: "GET" | "POST", path: string, query = "", body?: Record<string, unknown>) {
    const route = routes.get(`${method} ${path}`);
    if (!route) throw new Error(`missing route ${method} ${path}`);
    const url = `http://localhost${path}${query ? `?${query}` : ""}`;
    const req = new Request(url, {
      method,
      ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}),
    });
    const res = await route.fetch(req);
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  it("runs full HTTP history lifecycle: load -> save -> list -> milestone -> update -> snapshot -> export -> restore", async () => {
    const loaded = await call("GET", "/api/doc-studio/doc", "file=paper.md");
    expect(loaded.status).toBe(200);
    expect(loaded.json.absPath).toBe(join(workdir, "paper.md"));
    expect(String(loaded.json.fileUrl).startsWith("file://")).toBe(true);

    const saved = await call("POST", "/api/doc-studio/doc/save", "", {
      file: "paper.md",
      content: "# Draft\nLine A edited\nLine B\n",
    });
    expect(saved.status).toBe(200);

    const listed = await call("GET", "/api/doc-studio/history/list", "file=paper.md");
    expect(listed.status).toBe(200);
    const snaps = listed.json.snapshots as Array<{ id: string }>;
    expect(snaps.length).toBeGreaterThanOrEqual(2);
    const initialId = snaps[snaps.length - 1]!.id;

    const ms = await call("POST", "/api/doc-studio/history/milestone", "", {
      file: "paper.md",
      label: "Before Reviewer Edits",
    });
    expect(ms.status).toBe(200);
    expect((ms.json.entry as { pinned?: boolean; label?: string }).pinned).toBe(true);

    const upd = await call("POST", "/api/doc-studio/history/update", "", {
      file: "paper.md",
      snapshotId: initialId,
      pinned: true,
      label: "Initial Baseline",
    });
    expect(upd.status).toBe(200);
    expect((upd.json.entry as { label?: string }).label).toBe("Initial Baseline");

    const snap = await call("GET", "/api/doc-studio/history/snapshot", `file=paper.md&snapshotId=${initialId}&diffWithCurrent=true`);
    expect(snap.status).toBe(200);
    expect(snap.json.content).toBe("# Draft\nLine A\nLine B\n");
    expect(String(snap.json.unifiedDiff)).toContain("+Line A edited");

    const exp = await call("POST", "/api/doc-studio/history/export", "", {
      file: "paper.md",
      snapshotId: initialId,
    });
    expect(exp.status).toBe(200);
    expect(await readFile(join(workdir, String(exp.json.exportedFile)), "utf8")).toBe("# Draft\nLine A\nLine B\n");

    const restored = await call("POST", "/api/doc-studio/history/restore", "", {
      file: "paper.md",
      snapshotId: initialId,
    });
    expect(restored.status).toBe(200);
    expect(restored.json.preRestoreSnapshotId).toBeTruthy();
    expect(await readFile(join(workdir, "paper.md"), "utf8")).toBe("# Draft\nLine A\nLine B\n");
  });

  it("enforces workspace bounds and existence checks on /file/reveal", async () => {
    const traversal = await call("POST", "/api/doc-studio/file/reveal", "", {
      file: "../../etc/passwd",
      action: "reveal",
    });
    expect(traversal.status).toBe(400);

    const missing = await call("POST", "/api/doc-studio/file/reveal", "", {
      file: "does-not-exist.md",
      action: "reveal",
    });
    expect(missing.status).toBe(404);

    const noPdf = await call("POST", "/api/doc-studio/file/reveal", "", {
      file: "paper.md",
      action: "reveal",
      target: "pdf",
    });
    expect(noPdf.status).toBe(404);
  });
});
