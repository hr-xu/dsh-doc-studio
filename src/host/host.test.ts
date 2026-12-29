import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * End-to-end Host test: the real built bundle (dist/host/index.js, loaded through plugin.js)
 * is applied to a fake Cordis `ctx` that records registrations, then routes and tools are exercised.
 */
const repo = fileURLToPath(new URL("../..", import.meta.url));
const pluginEntry = join(repo, "plugin.js");
const hostBundle = join(repo, "dist", "host", "index.js");

interface FakeCtx {
  connection: { fetch: { register: (route: any) => () => Promise<void> } };
  tools: { register: (tool: any) => () => void };
  skills: { registerProvider: (create: (control: any) => any) => () => void };
  logger: () => { info: (...a: unknown[]) => void; warn: (...a: unknown[]) => void; error: (...a: unknown[]) => void };
  effect: (cb: () => () => void, label?: string) => () => void;
  get: (name: string) => unknown;
}

function createFakeCtx(extras: { llm?: unknown; agentDefaultModel?: unknown } = {}) {
  const routes = new Map<string, any>();
  const tools: any[] = [];
  let provider: any;
  const labels: string[] = [];
  const logs: string[] = [];
  const ctx: FakeCtx = {
    connection: { fetch: { register: (route) => { routes.set(`${route.methods[0]} ${route.path}`, route); return async () => {}; } } },
    tools: { register: (tool) => { tools.push(tool); return () => {}; } },
    skills: { registerProvider: (create) => { provider = create({ signal: new AbortController().signal, invalidate: () => {} }); return () => {}; } },
    logger: () => ({ info: (...a) => logs.push(a.join(" ")), warn: () => {}, error: () => {} }),
    effect: (cb, label) => { labels.push(label ?? ""); return cb(); },
    get: (name: string) => (extras as Record<string, unknown>)[name] as unknown,
  };
  return { ctx, routes, tools, provider: () => provider, labels, logs };
}

/** Mock `ctx.llm`: two providers (one local-* that must be skipped); `failFirst` makes attempt 1 throw a 503. */
function createMockLlm(chunks: string[], options: { failFirst?: boolean; hang?: boolean; flaky?: boolean } = {}) {
  const calls: Array<{ provider: string; model: string; purpose?: string; system?: string; messages: unknown }> = [];
  return {
    calls,
    listProviders: () => [{ id: "deepseek", name: "DeepSeek" }, { id: "local-codex", name: "Codex" }],
    listModels: async (provider: string) => {
      if (provider === "flaky") throw new Error("catalog unavailable");
      if (provider === "deepseek") {
        return [
          { provider, id: "deepseek-chat", name: "DeepSeek Chat", description: "general", badge: { text: "fast" } },
          { provider, id: "deepseek-vision", name: "Vision", inputModalities: ["image"] },
        ];
      }
      return [{ provider, id: "codex", name: "Codex" }];
    },
    stream: async function* (opts: { provider: string; model: string; purpose?: string; signal?: AbortSignal; system?: string; messages: Array<{ role: string; content: unknown }> }) {
      // Mirror the real adapters: they inspect content blocks, so a plain string fails exactly like
      // the reported "content.some is not a function".
      for (const m of opts.messages) {
        if (typeof m.content === "string") throw new TypeError("content.some is not a function");
        if (!(m.content as Array<{ type: string }>).some((part) => part.type === "text")) throw new TypeError("no text part");
      }
      calls.push({ provider: opts.provider, model: opts.model, purpose: opts.purpose, messages: opts.messages as unknown, system: opts.system });
      if (options.failFirst && calls.length === 1) throw Object.assign(new Error("upstream 503"), { status: 503 });
      if (options.hang) {
        await new Promise<void>((_resolve, reject) => opts.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
        return;
      }
      for (const text of chunks) yield { type: "text-delta", index: 0, text };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  };
}

async function readSseResponse(response: Response): Promise<Array<{ event: string; data: any }>> {
  const text: string = await response.text();
  return text.split("\n\n").filter((f: string) => f.trim()).map((frame: string) => ({
    event: frame.split("\n").find((l: string) => l.startsWith("event: "))!.slice(7),
    data: JSON.parse(frame.split("\n").find((l: string) => l.startsWith("data: "))!.slice(6)),
  }));
}

describe("Host plugin (plugin.js → dist/host/index.js)", () => {
  let root: string;
  let fake: ReturnType<typeof createFakeCtx>;
  const doc = "# Paper\n\nThe quick brown fox jumps over the lazy dog.\n";
  const llm = createMockLlm(["<replacement>Sure ", "thing</replacement> bye"]);

  beforeAll(async () => {
    execFileSync(process.execPath, [join(repo, "src", "host", "build.mjs")], { cwd: repo, stdio: "ignore" });
    root = await mkdtemp(join(tmpdir(), "ds-host-"));
    await writeFile(join(root, "paper.md"), doc);
    fake = createFakeCtx({ llm, agentDefaultModel: { currentSelection: () => ({ provider: "deepseek", model: "deepseek-chat" }) } });
    const plugin = await import(pluginEntry);
    expect(plugin.name).toBe("dsh-doc-studio");
    expect(plugin.inject).toEqual(["connection", "tools", "skills"]);
    await plugin.apply(fake.ctx as unknown, { workdir: await realpath(root), eventsRotationMs: 600 });
  }, 60_000);
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const call = async (method: "GET" | "POST", pathAndQuery: string, body?: unknown) => {
    const [path = "", query = ""] = pathAndQuery.split("?");
    const route = fake.routes.get(`${method} ${path}`);
    if (!route) throw new Error(`route not registered: ${method} ${path}`);
    const request = new Request(`http://127.0.0.1:62030${path}?${query}`, {
      method,
      ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    const response = await route.fetch(request);
    return { status: response.status, json: (await response.json()) as any };
  };

  it("registers forty-seven exact routes, eight flat tools and the bundled skill", () => {
    expect([...fake.routes.keys()].sort()).toEqual([
      "GET /api/doc-studio/asset",
      "GET /api/doc-studio/comments",
      "GET /api/doc-studio/doc",
      "GET /api/doc-studio/events",
      "GET /api/doc-studio/files",
      "GET /api/doc-studio/history/list",
      "GET /api/doc-studio/history/snapshot",
      "GET /api/doc-studio/inline-models",
      "GET /api/doc-studio/marks",
      "GET /api/doc-studio/tex/pdf",
      "GET /api/doc-studio/tex/pdf-worker.mjs",
      "GET /api/doc-studio/tex/project",
      "GET /api/doc-studio/watchlist",
      "POST /api/doc-studio/asset/upload",
      "POST /api/doc-studio/comments/add",
      "POST /api/doc-studio/comments/delete",
      "POST /api/doc-studio/comments/delete-message",
      "POST /api/doc-studio/comments/edit-message",
      "POST /api/doc-studio/comments/restore",
      "POST /api/doc-studio/comments/restore-message",
      "POST /api/doc-studio/doc/apply-revision",
      "POST /api/doc-studio/comments/prune-resolved",
      "POST /api/doc-studio/comments/reply",
      "POST /api/doc-studio/comments/resolve",
      "POST /api/doc-studio/comments/storage-mode",
      "POST /api/doc-studio/doc/save",
      "POST /api/doc-studio/file/reveal",
      "POST /api/doc-studio/history/export",
      "POST /api/doc-studio/history/milestone",
      "POST /api/doc-studio/history/restore",
      "POST /api/doc-studio/history/update",
      "POST /api/doc-studio/inline-edit",
      "POST /api/doc-studio/marks/import",
      "POST /api/doc-studio/marks/remove",
      "POST /api/doc-studio/marks/set",
      "POST /api/doc-studio/sync/resolve",
      "POST /api/doc-studio/sync/watch",
      "POST /api/doc-studio/tex/cancel",
      "POST /api/doc-studio/tex/compile",
      "POST /api/doc-studio/tex/project-annotations",
      "POST /api/doc-studio/tex/synctex/forward",
      "POST /api/doc-studio/tex/synctex/inverse",
      "POST /api/doc-studio/watchlist/add",
      "POST /api/doc-studio/watchlist/clear-clean",
      "POST /api/doc-studio/watchlist/recover",
      "POST /api/doc-studio/watchlist/remove",
      "POST /api/doc-studio/watchlist/reset-baseline",
    ].sort());
    for (const route of fake.routes.values()) {
      expect(route.requestBody).toBe("buffered");
      expect(["GET", "HEAD", "POST"]).toContain(route.methods[0]);
    }
    expect(fake.tools.map((t) => t.name)).toEqual(["comments_list", "marks_list", "comments_reply", "comments_resolve", "comments_add", "doc_history_list", "doc_history_read", "doc_history_edit_pairs"]);
    for (const tool of fake.tools) {
      expect(JSON.stringify(tool.parameters)).not.toMatch(/\$ref|anyOf|oneOf/);
      expect(typeof tool.output.render).toBe("function");
      expect(tool.output.schema.type).toBe("object");
    }
    expect(fake.provider()).toMatchObject({ name: "dsh-doc-studio" });
    expect(fake.labels.filter(Boolean)).toHaveLength(3);
    expect(fake.logs.join("\n")).toMatch(/host ready/);
  });

  it("serves the document round trip through the HTTP routes", async () => {
    const files = await call("GET", "/api/doc-studio/files");
    expect(files.status).toBe(200);
    expect(files.json).toMatchObject({ ok: true, workdir: await realpath(root), files: ["paper.md"] });

    const loaded = await call("GET", `/api/doc-studio/doc?file=paper.md`);
    expect(loaded.json).toMatchObject({ file: "paper.md", content: doc, storageMode: "sidecar", threads: [] });
    // Responses carry the event sequence so clients can drop out-of-order refetches.
    expect(typeof loaded.json.seq).toBe("number");

    const added = await call("POST", "/api/doc-studio/comments/add", { file: "paper.md", quote: "quick brown fox", body: "tighten", role: "human" });
    expect(added.status).toBe(200);
    expect(added.json.thread.resolvedRange).toMatchObject({ startLine: 3, endLine: 3 });

    const listed = await call("GET", "/api/doc-studio/comments?file=paper.md&status=open");
    expect(listed.json.threads).toHaveLength(1);
    expect(listed.json.seq).toBeGreaterThanOrEqual(0);
    const threadId = listed.json.threads[0].id;

    const replied = await call("POST", "/api/doc-studio/comments/reply", { file: "paper.md", threadId, body: "done" });
    expect(replied.json.thread.messages.map((m: any) => m.role)).toEqual(["human", "agent"]);

    const resolved = await call("POST", "/api/doc-studio/comments/resolve", { file: "paper.md", threadId, resolutionNote: "lgtm" });
    expect(resolved.json.thread.status).toBe("resolved");

    const inline = await call("POST", "/api/doc-studio/comments/storage-mode", { file: "paper.md", targetMode: "inline" });
    expect(inline.json.storageMode).toBe("inline");
    expect(await readFile(join(root, "paper.md"), "utf8")).toContain("<!-- @ds-comment:start");

    const pruned = await call("POST", "/api/doc-studio/comments/prune-resolved", { file: "paper.md" });
    expect(pruned.json.removed).toBe(1);
    expect(await readFile(join(root, "paper.md"), "utf8")).toBe(doc);

    const saved = await call("POST", "/api/doc-studio/doc/save", { file: "paper.md", content: "# Paper\n\nEdited.\n" });
    expect(saved.json).toMatchObject({ ok: true });
    expect(await readFile(join(root, "paper.md"), "utf8")).toBe("# Paper\n\nEdited.\n");
  });

  it("maps service errors to HTTP statuses", async () => {
    const missing = await call("GET", "/api/doc-studio/doc?file=nope.md");
    expect(missing.status).toBe(404);
    expect(missing.json).toMatchObject({ ok: false, error: { code: "FILE_NOT_FOUND" } });
    const traversal = await call("GET", "/api/doc-studio/doc?file=../paper.md");
    expect(traversal.status).toBe(400);
    const bad = await call("POST", "/api/doc-studio/comments/add", { file: "paper.md" });
    expect(bad.status).toBe(400);
    const badJson = await fake.routes.get("POST /api/doc-studio/comments/add").fetch(
      new Request("http://127.0.0.1/api/doc-studio/comments/add", { method: "POST", body: "{nope" }),
    );
    expect(badJson.status).toBe(400);
  });

  it("marks: set → list → update → remove through the routes, document untouched, marks_list for agents", async () => {
    const tool = (name: string) => fake.tools.find((t) => t.name === name)!;
    // a document of its own: earlier cases may have left paper.md in inline mode or rewritten
    await writeFile(join(root, "marked.md"), doc);
    const file = "marked.md";
    const added = await call("POST", "/api/doc-studio/marks/set", { file, quote: "quick brown fox", kind: "keep", note: "this is the voice" });
    expect(added.status).toBe(200);
    expect(added.json.mark).toMatchObject({ kind: "keep", note: "this is the voice" });
    expect(added.json.mark.resolvedRange).toMatchObject({ startLine: 3, endLine: 3 });
    const id = added.json.mark.id as string;

    // a thread mutation must not drop the mark, and the document bytes never change
    await call("POST", "/api/doc-studio/comments/add", { file, quote: "lazy dog", body: "note" });
    const loaded = await call("GET", `/api/doc-studio/doc?file=${file}`);
    expect(loaded.json.marks).toHaveLength(1);
    expect(loaded.json.content).toBe(doc);
    expect(await readFile(join(root, file), "utf8")).toBe(doc);

    const listed = await call("GET", `/api/doc-studio/marks?file=${file}`);
    expect(listed.json.marks[0]).toMatchObject({ id, currentStartLine: 3, orphaned: false });

    const updated = await call("POST", "/api/doc-studio/marks/set", { file, id, kind: "like", note: null });
    expect(updated.json.mark).toMatchObject({ kind: "like" });
    expect(updated.json.mark.note).toBeUndefined();

    const viaTool = (await tool("marks_list").execute({ file }, { signal: new AbortController().signal })) as { files: Array<{ marks: Array<Record<string, unknown>> }> };
    expect(viaTool.files[0]!.marks[0]).toMatchObject({ id, kind: "like", exact: "quick brown fox", meaning: expect.any(String), currentStartLine: 3 });

    expect((await call("POST", "/api/doc-studio/marks/set", { file, quote: "lazy dog", kind: "sparkle" })).status).toBe(400);
    const removed = await call("POST", "/api/doc-studio/marks/remove", { file, id });
    expect(removed.json.marks).toHaveLength(0);
    expect(removed.json.removed.id).toBe(id);
    expect((await call("POST", "/api/doc-studio/marks/remove", { file, id })).status).toBe(404);
    await rm(join(root, file));
    await rm(join(root, ".ds-comments", "marked.md.json"), { force: true });
  });

  it("tools run through the DSH tool shape and default to the agent cwd", async () => {
    const tool = (name: string) => fake.tools.find((t) => t.name === name)!;
    const list = tool("comments_list"), add = tool("comments_add");
    const render = add.output.render({}, { a: 1 });
    expect(render).toEqual([{ type: "text", text: JSON.stringify({ a: 1 }, null, 2) }]);
    const added = await add.execute({ file: "paper.md", quote: "Edited.", body: "why edited?" }, { signal: new AbortController().signal, agent: { cwd: root } });
    expect(added.thread.status).toBe("open");
    const listed = await list.execute({ file: "paper.md" }, { signal: new AbortController().signal, agent: { meta: { cwd: root } } });
    expect(listed.total).toBe(1);
    await expect(add.execute({ file: "paper.md", body: "x" }, { signal: new AbortController().signal })).rejects.toThrow(/anchor/);
    await expect(add.execute({ file: "paper.md", body: "x", quote: "nope" }, { signal: new AbortController().signal, agent: { cwd: root } })).rejects.toThrow(/quote not found/);
  });

  it("serves the bundled doc-review skill", async () => {
    const candidates = await fake.provider().list({});
    expect(candidates[0]).toMatchObject({ name: "doc-review", source: "bundled", rank: 600, invocation: { modelInvocable: true, userInvocable: true } });
    const definition = await fake.provider().get(candidates[0], {});
    expect(definition.content).toContain("comments_list");
    expect(definition.description).toMatch(/review/i);
  });

  it("edits, deletes and restores comment threads through the routes", async () => {
    await writeFile(join(root, "edit.md"), "# Edit\n\nA sentence to annotate.\n");
    const added = await call("POST", "/api/doc-studio/comments/add", { file: "edit.md", quote: "A sentence", body: "original note" });
    const threadId = added.json.thread.id as string;
    const messageId = added.json.thread.messages[0].id as string;

    const edited = await call("POST", "/api/doc-studio/comments/edit-message", { file: "edit.md", threadId, messageId, body: "edited note" });
    expect(edited.json.thread.messages[0]).toMatchObject({ body: "edited note", editedAt: expect.any(String) });
    expect((await call("POST", "/api/doc-studio/comments/edit-message", { file: "edit.md", threadId, messageId, body: " " })).status).toBe(400);

    const deleted = await call("POST", "/api/doc-studio/comments/delete", { file: "edit.md", threadId });
    expect(deleted.json.removed.id).toBe(threadId);
    expect((await call("GET", "/api/doc-studio/comments?file=edit.md&status=all")).json.threads).toHaveLength(0);

    const restored = await call("POST", "/api/doc-studio/comments/restore", { file: "edit.md", thread: deleted.json.removed });
    expect(restored.json.thread).toMatchObject({ id: threadId, orphaned: false });
    expect(restored.json.thread.messages[0].body).toBe("edited note");

    const gone = await call("POST", "/api/doc-studio/comments/delete-message", { file: "edit.md", threadId, messageId });
    expect(gone.json).toMatchObject({ thread: null, removedThread: { id: threadId } });
    expect((await call("POST", "/api/doc-studio/comments/delete", { file: "edit.md", threadId })).status).toBe(404);
  });

  it("applies a candidate revision onto the reviewed base and reports a stale base as 409 with details", async () => {
    await writeFile(join(root, "rev.md"), "# Rev\n\nOld phrase here.\n");
    const base = "# Rev\n\nOld phrase here.\n";
    const from = base.indexOf("Old phrase");
    const stale = await call("POST", "/api/doc-studio/doc/apply-revision", { file: "rev.md", baseHash: "0".repeat(64), edits: [{ from, to: from + 10, insert: "New phrase" }] });
    expect(stale.status).toBe(409);
    expect(stale.json.error).toMatchObject({ code: "VERSION_CONFLICT", details: { currentContent: base } });

    const applied = await call("POST", "/api/doc-studio/doc/apply-revision", { file: "rev.md", baseHash: stale.json.error.details.currentHash, edits: [{ from, to: from + 10, insert: "New phrase" }] });
    expect(applied.json).toMatchObject({ ok: true, content: "# Rev\n\nNew phrase here.\n" });
    expect(await readFile(join(root, "rev.md"), "utf8")).toBe("# Rev\n\nNew phrase here.\n");
    expect((await call("POST", "/api/doc-studio/doc/apply-revision", { file: "rev.md", baseHash: applied.json.baselineHash, edits: [{ from: 0, to: 2 }] })).status).toBe(400);

    const conflictSave = await call("POST", "/api/doc-studio/doc/save", { file: "rev.md", content: "x", expectedHash: "f".repeat(64) });
    expect(conflictSave.status).toBe(409);
  });

  it("inline-models: lists text-capable models of usable providers, reports failures, resolves the default", async () => {
    const llm2 = createMockLlm([], { flaky: true });
    const base = llm2.listProviders.bind(llm2);
    llm2.listProviders = () => [...base(), { id: "flaky", name: "Flaky" }];
    const ctx7 = createFakeCtx({ llm: llm2, agentDefaultModel: { currentSelection: () => ({ provider: "deepseek", model: "deepseek-chat" }) } });
    const plugin = await import(pluginEntry);
    await plugin.apply(ctx7.ctx as unknown, { workdir: await realpath(root) });
    const res = await ctx7.routes.get("GET /api/doc-studio/inline-models").fetch(new Request("http://127.0.0.1/api/doc-studio/inline-models"));
    expect(res.status).toBe(200);
    const catalog = await res.json();
    expect(catalog.default).toEqual({ provider: "deepseek", model: "deepseek-chat", backend: "dsh", source: "agent-default", label: "deepseek/deepseek-chat" });
    expect(catalog.models.map((m: { label: string }) => m.label)).toEqual(["deepseek/deepseek-chat"]); // local-codex skipped, image-only dropped
    expect(catalog.models[0]).toMatchObject({ providerName: "DeepSeek", modelName: "DeepSeek Chat", description: "general", badge: "fast" });
    expect(catalog.unavailable).toEqual([{ provider: "flaky", error: "模型列表暂时不可用" }]);
    expect(catalog.byok).toBeUndefined();

    // Without any host model the default is null and the catalog is empty (BYOK only, if configured).
    const ctx8 = createFakeCtx({});
    await plugin.apply(ctx8.ctx as unknown, { workdir: await realpath(root), byok: { baseURL: "http://x", model: "byok-model", apiKey: "k" } });
    const bare = await (await ctx8.routes.get("GET /api/doc-studio/inline-models").fetch(new Request("http://127.0.0.1/api/doc-studio/inline-models"))).json();
    expect(bare).toEqual({ ok: true, default: { provider: undefined, model: "byok-model", backend: "byok", source: "byok", label: "byok-model" }, models: [], byok: { model: "byok-model" }, unavailable: [] });
  }, 30_000);

  it("inline-edit: an explicitly selected model that is unavailable fails with 400 instead of being swapped", async () => {
    const llm3 = createMockLlm(["<replacement>never</replacement>"]);
    const ctx9 = createFakeCtx({ llm: llm3, agentDefaultModel: { currentSelection: () => ({ provider: "deepseek", model: "deepseek-chat" }) } });
    const plugin = await import(pluginEntry);
    await plugin.apply(ctx9.ctx as unknown, { workdir: await realpath(root) });
    const res = await ctx9.routes.get("POST /api/doc-studio/inline-edit").fetch(new Request("http://127.0.0.1/api/doc-studio/inline-edit", {
      method: "POST",
      body: JSON.stringify({ mode: "edit", fileKind: "md", instruction: "x", selection: "s", provider: "gone", model: "removed-model" }),
    }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: "MODEL_UNAVAILABLE" } });
    expect(llm3.calls).toHaveLength(0);
    // A usable explicit choice wins over the default and is reported in meta with its source.
    const chosen = await readSseResponse(await ctx9.routes.get("POST /api/doc-studio/inline-edit").fetch(new Request("http://127.0.0.1/api/doc-studio/inline-edit", {
      method: "POST",
      body: JSON.stringify({ mode: "edit", fileKind: "md", instruction: "x", selection: "s", provider: "deepseek", model: "deepseek-chat" }),
    })));
    expect(chosen[0]!.data).toMatchObject({ backend: "dsh", provider: "deepseek", model: "deepseek-chat", source: "request" });
  }, 30_000);

  /** Read one SSE connection to its end and split it into frames. */
  async function readSse(query: string) {
    const route = fake.routes.get("GET /api/doc-studio/events");
    const request = new Request(`http://127.0.0.1:62030/api/doc-studio/events?${query}`, { signal: new AbortController().signal });
    const response = await route.fetch(request);
    expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-cache, no-transform");
    const text: string = await response.text();
    return text.split("\n\n").filter((f: string) => f.trim()).map((frame: string) => {
      const get = (key: string) => frame.split("\n").find((l: string) => l.startsWith(`${key}: `))?.slice(key.length + 2);
      return { id: Number(get("id")), event: get("event")!, data: JSON.parse(get("data")!) };
    });
  }
  const workdirQuery = async () => `workdir=${encodeURIComponent(await realpath(root))}`;

  it("sync/watch reports the snapshot and tracks dirty drafts through the route", async () => {
    await writeFile(join(root, "sync-a.md"), "# Sync\n\nOriginal.\n");
    const watch = await call("POST", "/api/doc-studio/sync/watch", { file: "sync-a.md", editorDirty: true, localDraftText: "# Paper\n\nEdited by human.\n" });
    expect(watch.status).toBe(200);
    expect(watch.json).toMatchObject({ ok: true, file: "sync-a.md", editorDirty: true, hasConflict: false, hasExternalDiff: false });
    expect(watch.json.baselineHash).toMatch(/^[0-9a-f]{64}$/);

    await writeFile(join(root, "sync-a.md"), "# Sync\n\nOriginal, agent rewrote this.\n");
    await new Promise((r) => setTimeout(r, 350));
    const again = await call("POST", "/api/doc-studio/sync/watch", { file: "sync-a.md", editorDirty: true, localDraftText: "# Sync\n\nOriginal, edited by human.\n" });
    expect(again.json.hasConflict).toBe(true);
    expect(again.json.mergedText).toContain("Original, edited by human.");
  });

  it("sync/resolve writes the approved text to disk and clears the Diff", async () => {
    await writeFile(join(root, "sync-b.md"), "# Sync B\n\nDraft.\n");
    await call("POST", "/api/doc-studio/sync/watch", { file: "sync-b.md" });
    const approved = "# Sync B\n\nHuman approved.\n";
    const partial = await call("POST", "/api/doc-studio/sync/resolve", { file: "sync-b.md", content: approved, baselineContent: approved, remainingChunks: 2 });
    expect(partial.json).toMatchObject({ ok: true, hasExternalDiff: true });
    expect(await readFile(join(root, "sync-b.md"), "utf8")).toBe(approved);
    const final = await call("POST", "/api/doc-studio/sync/resolve", { file: "sync-b.md", content: approved, baselineContent: approved, remainingChunks: 0 });
    expect(final.json).toMatchObject({ ok: true, hasExternalDiff: false });
    expect(final.json.baselineHash).toBe(final.json.diskHash);
    const bad = await call("POST", "/api/doc-studio/sync/resolve", { file: "paper.md" });
    expect(bad.status).toBe(400);
  });

  it("asset route serves local relative and absolute images and blocks non-image extensions", async () => {
    const imgDir = join(root, "assets");
    await mkdir(imgDir, { recursive: true });
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const pngPath = join(imgDir, "chart.png");
    const svgPath = join(imgDir, "diagram.svg");
    await writeFile(pngPath, pngBytes);
    await writeFile(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');

    const assetRoute = fake.routes.get("GET /api/doc-studio/asset")!;
    const relRes = await assetRoute.fetch(
      new Request(`http://127.0.0.1/api/doc-studio/asset?file=paper.md&src=${encodeURIComponent("./assets/chart.png")}`),
    );
    expect(relRes.status).toBe(200);
    expect(relRes.headers.get("content-type")).toBe("image/png");

    const absRes = await assetRoute.fetch(
      new Request(`http://127.0.0.1/api/doc-studio/asset?src=${encodeURIComponent(svgPath)}`),
    );
    expect(absRes.status).toBe(200);
    expect(absRes.headers.get("content-type")).toBe("image/svg+xml");
    expect(absRes.headers.get("content-security-policy")).toBe("sandbox");

    const forbidden = await assetRoute.fetch(
      new Request(`http://127.0.0.1/api/doc-studio/asset?file=paper.md&src=${encodeURIComponent("paper.md")}`),
    );
    expect(forbidden.status).toBe(403);

    const missing = await assetRoute.fetch(
      new Request(`http://127.0.0.1/api/doc-studio/asset?file=paper.md&src=${encodeURIComponent("./assets/nope.png")}`),
    );
    expect(missing.status).toBe(404);
  });

  it("events: rotates gracefully after the configured period and streams live sync events", async () => {
    await call("POST", "/api/doc-studio/sync/watch", { file: "paper.md" });
    const q = await workdirQuery();
    const reading = readSse(q);
    await new Promise((r) => setTimeout(r, 40));
    await writeFile(join(root, "paper.md"), "# Paper\n\nChanged while streaming.\n");
    const frames = await reading;
    expect(frames.at(-1)).toMatchObject({ event: "rotate" });
    const sync = frames.find((f) => f.event === "sync" && f.data.file === "paper.md");
    expect(sync?.data).toMatchObject({ file: "paper.md", hasExternalDiff: true });
    expect(sync!.data.diskText).toContain("Changed while streaming");
    // Sequence numbers increase monotonically across frames.
    const ids = frames.map((f) => f.id);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
  }, 10_000);

  it("events: replays after lastEventId without losing or duplicating events", async () => {
    await call("POST", "/api/doc-studio/sync/watch", { file: "paper.md" });
    const first = await readSse(`${await workdirQuery()}&lastEventId=0`);
    expect(first.length).toBeGreaterThan(0);
    const lastSeq = first.at(-1)!.id;
    // Everything is replayed from the ring buffer for an older cursor, nothing for the newest one.
    const fromMiddle = await readSse(`${await workdirQuery()}&lastEventId=${first[0]!.id}`);
    expect(fromMiddle.map((f) => f.id)).toEqual(first.slice(1).map((f) => f.id));
    const afterLast = await readSse(`${await workdirQuery()}&lastEventId=${lastSeq}`);
    expect(afterLast.filter((f) => f.event !== "rotate")).toEqual([]);
  }, 10_000);

  it("events: an external sidecar write pushes a comments event", async () => {
    await call("POST", "/api/doc-studio/sync/watch", { file: "paper.md" });
    const reading = readSse(await workdirQuery());
    await new Promise((r) => setTimeout(r, 40));
    const sidecarPath = join(await realpath(root), ".ds-comments", "paper.md.json");
    await mkdir(dirname(sidecarPath), { recursive: true });
    await writeFile(sidecarPath, JSON.stringify({ version: 1, file: "paper.md", threads: [] }));
    const frames = await reading;
    const comments = frames.filter((f) => f.event === "comments");
    expect(comments.some((f) => f.data.file === "paper.md" && f.data.reason === "sidecar")).toBe(true);
    // A workdir that does not exist is refused before any stream opens.
    const missing = await fake.routes.get("GET /api/doc-studio/events").fetch(new Request("http://127.0.0.1/api/doc-studio/events?workdir=/nonexistent/dir"));
    expect(missing.status).toBe(400);
  }, 10_000);

  it("inline-edit: streams meta → delta (tag stripped) → done through ctx.llm.stream with purpose 'inline-edit'", async () => {
    llm.calls.length = 0;
    const response = await fake.routes.get("POST /api/doc-studio/inline-edit").fetch(new Request("http://127.0.0.1/api/doc-studio/inline-edit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "edit", fileKind: "tex", instruction: "tighten", selection: "The loss is minimised.", prefixContext: "", suffixContext: "" }),
    }));
    expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    const frames = await readSseResponse(response);
    expect(frames[0]).toEqual({ event: "meta", data: { backend: "dsh", model: "deepseek-chat", provider: "deepseek", source: "agent-default" } });
    expect(frames.filter((f) => f.event === "delta").map((f) => f.data.text).join("")).toBe("Sure thing");
    expect(frames.at(-1)).toEqual({ event: "done", data: { fullText: "Sure thing", backend: "dsh", model: "deepseek-chat" } });
    expect(llm.calls[0]).toMatchObject({ provider: "deepseek", model: "deepseek-chat", purpose: "inline-edit" });
    expect(JSON.stringify(llm.calls)).not.toContain("local-codex");
    // Wire shape (upstream MessageBase.content): system prompt in the one-shot slot, user content as text blocks.
    expect(llm.calls[0]!.system).toContain("<replacement>");
    expect(llm.calls[0]!.system).toContain("\\cite{");
    expect(llm.calls[0]!.messages).toEqual([
      { role: "user", content: [{ type: "text", text: expect.stringContaining("<selection>") }] },
    ]);
  });

  it("inline-edit: request/provider/model win over the default; a transient failure before the first token is retried once", async () => {
    const retryLlm = createMockLlm(["<replacement>", "ok</replacement>"], { failFirst: true });
    const ctx2 = createFakeCtx({ llm: retryLlm });
    const plugin = await import(pluginEntry);
    await plugin.apply(ctx2.ctx as unknown, { workdir: await realpath(root) });
    const response = await ctx2.routes.get("POST /api/doc-studio/inline-edit").fetch(new Request("http://127.0.0.1/api/doc-studio/inline-edit", {
      method: "POST",
      body: JSON.stringify({ mode: "edit", fileKind: "md", instruction: "x", selection: "s", provider: "deepseek", model: "deepseek-flash" }),
    }));
    const frames = await readSseResponse(response);
    expect(frames[0]!.data).toEqual({ backend: "dsh", model: "deepseek-flash", provider: "deepseek", source: "request" });
    expect(frames.at(-1)!.data.fullText).toBe("ok");
    expect(retryLlm.calls).toHaveLength(2);
  }, 30_000);

  it("inline-edit: Esc (request abort) stops the underlying stream and reports ABORTED", async () => {
    const hangLlm = createMockLlm([], { hang: true });
    const ctx3 = createFakeCtx({ llm: hangLlm });
    const plugin = await import(pluginEntry);
    await plugin.apply(ctx3.ctx as unknown, { workdir: await realpath(root) });
    const controller = new AbortController();
    const reading = readSseResponse(await ctx3.routes.get("POST /api/doc-studio/inline-edit").fetch(new Request("http://127.0.0.1/api/doc-studio/inline-edit", {
      method: "POST",
      body: JSON.stringify({ mode: "edit", fileKind: "md", instruction: "x", selection: "s" }),
      signal: controller.signal,
    })));
    await new Promise((r) => setTimeout(r, 30));
    controller.abort();
    const frames = await reading;
    expect(hangLlm.calls).toHaveLength(1);
    expect(frames.some((f) => f.event === "error" && f.data.code === "ABORTED")).toBe(true);
    expect(frames.some((f) => f.event === "done")).toBe(false);
  }, 30_000);

  it("inline-edit: ask mode passes text through untouched; bad bodies are rejected with 400", async () => {
    const askLlm = createMockLlm(["Answer with $x^2$."]);
    const ctx4 = createFakeCtx({ llm: askLlm });
    const plugin = await import(pluginEntry);
    await plugin.apply(ctx4.ctx as unknown, { workdir: await realpath(root) });
    const route = ctx4.routes.get("POST /api/doc-studio/inline-edit");
    const frames = await readSseResponse(await route.fetch(new Request("http://127.0.0.1/api/doc-studio/inline-edit", {
      method: "POST",
      body: JSON.stringify({ mode: "ask", fileKind: "md", instruction: "explain", selection: "s" }),
    })));
    expect(frames.at(-1)!.data.fullText).toBe("Answer with $x^2$.");
    const bad = await route.fetch(new Request("http://127.0.0.1/api/doc-studio/inline-edit", { method: "POST", body: JSON.stringify({ mode: "edit", fileKind: "md" }) }));
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ ok: false, error: { code: "BAD_REQUEST" } });
  }, 30_000);

  it("inline-edit: falls back to BYOK when the host has no llm service", async () => {
    const originalFetch = globalThis.fetch;
    const seen: Array<{ url: string; auth: string | null; body: any }> = [];
    globalThis.fetch = (async (url: string | URL, init: RequestInit) => {
      seen.push({ url: String(url), auth: new Headers(init.headers).get("authorization"), body: JSON.parse(String(init.body)) });
      const sse = [
        'data: {"choices":[{"delta":{"content":"<replacement>Byok "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"answer</replacement>"}}]}\n\n',
        "data: [DONE]\n\n",
      ].join("");
      return new Response(sse, { status: 200 });
    }) as unknown as typeof fetch;
    try {
      const ctx5 = createFakeCtx({});
      const plugin = await import(pluginEntry);
      await plugin.apply(ctx5.ctx as unknown, { workdir: await realpath(root), byok: { baseURL: "https://byok.example/v1/", model: "byok-model", apiKey: "sk-byok-secret" } });
      const route = ctx5.routes.get("POST /api/doc-studio/inline-edit");
      const frames = await readSseResponse(await route.fetch(new Request("http://127.0.0.1/api/doc-studio/inline-edit", {
        method: "POST",
        body: JSON.stringify({ mode: "edit", fileKind: "md", instruction: "x", selection: "s" }),
      })));
      expect(frames[0]!.data).toEqual({ backend: "byok", model: "byok-model", provider: undefined, source: "byok" });
      expect(frames.at(-1)!.data.fullText).toBe("Byok answer");
      expect(seen[0]).toMatchObject({ url: "https://byok.example/v1/chat/completions", auth: "Bearer sk-byok-secret" });
      expect(seen[0]!.body).toMatchObject({ model: "byok-model", stream: true });
      // Without BYOK and without llm the endpoint reports a clean 503.
      const ctx6 = createFakeCtx({});
      await plugin.apply(ctx6.ctx as unknown, { workdir: await realpath(root) });
      const none = await ctx6.routes.get("POST /api/doc-studio/inline-edit").fetch(new Request("http://127.0.0.1/api/doc-studio/inline-edit", {
        method: "POST",
        body: JSON.stringify({ mode: "edit", fileKind: "md", instruction: "x", selection: "s" }),
      }));
      expect(none.status).toBe(503);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }, 30_000);

  it("uploads pasted/dropped images into sibling .assets/ and serves them back safely", async () => {
    // 1x1 transparent PNG
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const nestedDir = join(root, "articles", "post-1");
    await mkdir(nestedDir, { recursive: true });
    await writeFile(join(nestedDir, "draft.md"), "# Draft\n");

    const res = await call("POST", "/api/doc-studio/asset/upload", {
      file: "articles/post-1/draft.md",
      dataBase64: pngBase64,
      mimeType: "image/png",
      filename: "clipboard.png",
    });
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.relPath).toMatch(/^\.assets\/image-\d{8}-\d{6}-[0-9a-f]{12}\.png$/);
    expect(res.json.workspaceRelPath).toBe(`articles/post-1/${res.json.relPath}`);
    expect(res.json.mimeType).toBe("image/png");
    expect(res.json.bytes).toBeGreaterThan(0);

    // Written atomically into sibling .assets/ and readable via GET /api/doc-studio/asset
    const onDisk = await readFile(join(nestedDir, res.json.relPath));
    expect(onDisk.equals(Buffer.from(pngBase64, "base64"))).toBe(true);

    const assetRoute = fake.routes.get("GET /api/doc-studio/asset");
    const assetUrl = `http://127.0.0.1:62030/api/doc-studio/asset?file=${encodeURIComponent("articles/post-1/draft.md")}&src=${encodeURIComponent(res.json.relPath)}`;
    const fetched = await assetRoute.fetch(new Request(assetUrl));
    expect(fetched.status).toBe(200);
    expect(fetched.headers.get("content-type")).toBe("image/png");
    expect(fetched.headers.get("cache-control")).toBe("private, no-cache");
    const uploadEtag = fetched.headers.get("etag");
    expect(uploadEtag).toBeTruthy();
    expect(Buffer.from(await fetched.arrayBuffer()).equals(onDisk)).toBe(true);

    // Conditional If-None-Match returns 304 Not Modified without resending bytes
    const cached304 = await assetRoute.fetch(new Request(assetUrl, { headers: { "if-none-match": uploadEtag! } }));
    expect(cached304.status).toBe(304);

    // Even files inside `.assets/` immediately revalidate on disk overwrite instead of staying stale
    const updatedBytes = Buffer.concat([onDisk, Buffer.from([0xde, 0xad, 0xbe, 0xef])]);
    await writeFile(join(nestedDir, res.json.relPath), updatedBytes);
    const revalidated = await assetRoute.fetch(new Request(assetUrl, { headers: { "if-none-match": uploadEtag! } }));
    expect(revalidated.status).toBe(200);
    expect(revalidated.headers.get("etag")).not.toBe(uploadEtag);
    expect(Buffer.from(await revalidated.arrayBuffer()).equals(updatedBytes)).toBe(true);

    // Ordinary user-editable image uses `private, no-cache` + ETag and invalidates when modified on disk
    const editablePng = join(nestedDir, "figure.png");
    await writeFile(editablePng, onDisk);
    const figUrl = `http://127.0.0.1:62030/api/doc-studio/asset?file=${encodeURIComponent("articles/post-1/draft.md")}&src=figure.png`;
    const fig1 = await assetRoute.fetch(new Request(figUrl));
    expect(fig1.status).toBe(200);
    expect(fig1.headers.get("cache-control")).toBe("private, no-cache");
    const figEtag1 = fig1.headers.get("etag")!;
    const fig304 = await assetRoute.fetch(new Request(figUrl, { headers: { "if-none-match": figEtag1 } }));
    expect(fig304.status).toBe(304);
    await writeFile(editablePng, Buffer.concat([onDisk, Buffer.from([0x00, 0x01])]));
    const fig2 = await assetRoute.fetch(new Request(figUrl, { headers: { "if-none-match": figEtag1 } }));
    expect(fig2.status).toBe(200);
    expect(fig2.headers.get("etag")).not.toBe(figEtag1);

    // Reject spoofed magic bytes (text claiming to be image/png)
    const spoofed = await call("POST", "/api/doc-studio/asset/upload", {
      file: "articles/post-1/draft.md",
      dataBase64: Buffer.from("not-a-real-png-header").toString("base64"),
      mimeType: "image/png",
    });
    expect(spoofed.status).toBe(400);
    expect(spoofed.json.error.code).toBe("INVALID_IMAGE_DATA");

    // Reject unsupported non-image MIME even when filename looks like .png (no unsafe ext fallback)
    const badMime = await call("POST", "/api/doc-studio/asset/upload", {
      file: "articles/post-1/draft.md",
      dataBase64: pngBase64,
      mimeType: "text/html",
      filename: "disguised.png",
    });
    expect(badMime.status).toBe(400);
    expect(badMime.json.error.code).toBe("UNSUPPORTED_IMAGE_TYPE");

    // Reject non-AVIF ISO BMFF container (e.g. mp42) masquerading as image/avif; accept valid avif brand
    const fakeMp4 = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, // size + ftyp
      0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00, // mp42 + minor
      0x6d, 0x70, 0x34, 0x32, 0x69, 0x73, 0x6f, 0x6d, // mp42 isom
    ]);
    const badAvif = await call("POST", "/api/doc-studio/asset/upload", {
      file: "articles/post-1/draft.md",
      dataBase64: fakeMp4.toString("base64"),
      mimeType: "image/avif",
    });
    expect(badAvif.status).toBe(400);
    expect(badAvif.json.error.code).toBe("INVALID_IMAGE_DATA");

    const realAvif = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
      0x61, 0x76, 0x69, 0x66, 0x00, 0x00, 0x00, 0x00,
      0x61, 0x76, 0x69, 0x66, 0x6d, 0x69, 0x66, 0x31,
    ]);
    const okAvif = await call("POST", "/api/doc-studio/asset/upload", {
      file: "articles/post-1/draft.md",
      dataBase64: realAvif.toString("base64"),
      mimeType: "image/avif",
    });
    expect(okAvif.status).toBe(200);
    expect(okAvif.json.relPath).toMatch(/\.avif$/);

    // Reject SVG uploads (paused in v1 for safety; viewing existing SVGs via GET /asset stays supported)
    const svgUpload = await call("POST", "/api/doc-studio/asset/upload", {
      file: "articles/post-1/draft.md",
      dataBase64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>').toString("base64"),
      mimeType: "image/svg+xml",
      filename: "diagram.svg",
    });
    expect(svgUpload.status).toBe(400);
    expect(svgUpload.json.error.code).toBe("UNSUPPORTED_IMAGE_TYPE");

    // Existing .svg files on disk still serve safely with sandbox CSP via GET /api/doc-studio/asset
    await writeFile(join(nestedDir, "existing.svg"), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    const svgGet = await assetRoute.fetch(
      new Request(
        `http://127.0.0.1:62030/api/doc-studio/asset?file=${encodeURIComponent("articles/post-1/draft.md")}&src=existing.svg`,
      ),
    );
    expect(svgGet.status).toBe(200);
    expect(svgGet.headers.get("content-security-policy")).toBe("sandbox");

    // Reject nonexistent doc, non-md/tex doc, and directory impersonating a .md file
    const ghostDoc = await call("POST", "/api/doc-studio/asset/upload", {
      file: "ghost-dir/does-not-exist.md",
      dataBase64: pngBase64,
      mimeType: "image/png",
    });
    expect(ghostDoc.status).toBe(404);
    expect(ghostDoc.json.error.code).toBe("DOC_NOT_FOUND");

    await writeFile(join(nestedDir, "notes.txt"), "plain");
    const badDocExt = await call("POST", "/api/doc-studio/asset/upload", {
      file: "articles/post-1/notes.txt",
      dataBase64: pngBase64,
      mimeType: "image/png",
    });
    expect(badDocExt.status).toBe(400);
    expect(badDocExt.json.error.code).toBe("UNSUPPORTED_DOCUMENT");

    const fakeMdDir = join(nestedDir, "dir-as-file.md");
    await mkdir(fakeMdDir, { recursive: true });
    const dirAsFile = await call("POST", "/api/doc-studio/asset/upload", {
      file: "articles/post-1/dir-as-file.md",
      dataBase64: pngBase64,
      mimeType: "image/png",
    });
    expect(dirAsFile.status).toBe(400);
    expect(dirAsFile.json.error.code).toBe("NOT_A_FILE");

    // Reject oversized content-length header on upload route, without capping unrelated POST routes like doc/save
    const uploadRoute = fake.routes.get("POST /api/doc-studio/asset/upload");
    const tooBig = await uploadRoute.fetch(
      new Request("http://127.0.0.1:62030/api/doc-studio/asset/upload", {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": String(30 * 1024 * 1024) },
        body: "{}",
      }),
    );
    expect(tooBig.status).toBe(413);

    const saveRoute = fake.routes.get("POST /api/doc-studio/doc/save");
    const saveWithLargeHeader = await saveRoute.fetch(
      new Request("http://127.0.0.1:62030/api/doc-studio/doc/save", {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": String(30 * 1024 * 1024) },
        body: JSON.stringify({ file: "articles/post-1/draft.md", content: "# Draft\n" }),
      }),
    );
    expect(saveWithLargeHeader.status).toBe(200);

    // Reject .assets symlink (both outside and inside workdir)
    const outsideDir = await mkdtemp(join(tmpdir(), "ds-outside-"));
    try {
      const symDocDir = join(root, "sym-escape");
      await mkdir(symDocDir, { recursive: true });
      await writeFile(join(symDocDir, "note.md"), "# Note\n");
      await symlink(outsideDir, join(symDocDir, ".assets"));
      const escaped = await call("POST", "/api/doc-studio/asset/upload", {
        file: "sym-escape/note.md",
        dataBase64: pngBase64,
        mimeType: "image/png",
      });
      expect(escaped.status).toBe(400);
      expect(escaped.json.error.code).toBe("DOC_STUDIO_PATH");

      const insideSymDocDir = join(root, "sym-inside");
      const insideTarget = join(root, "real-folder");
      await mkdir(insideSymDocDir, { recursive: true });
      await mkdir(insideTarget, { recursive: true });
      await writeFile(join(insideSymDocDir, "note.md"), "# Note\n");
      await symlink(insideTarget, join(insideSymDocDir, ".assets"));
      const insideSym = await call("POST", "/api/doc-studio/asset/upload", {
        file: "sym-inside/note.md",
        dataBase64: pngBase64,
        mimeType: "image/png",
      });
      expect(insideSym.status).toBe(400);
      expect(insideSym.json.error.code).toBe("DOC_STUDIO_PATH");
    } finally {
      await rm(outsideDir, { recursive: true, force: true });
    }
  });
});
