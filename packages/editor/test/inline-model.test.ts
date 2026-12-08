// @vitest-environment node
import { describe, expect, it } from "vitest";
import { loadInlineModelPreference, saveInlineModelPreference, sameModel, modelLabel } from "../src/inline-model-preference.js";
import { createHttpAdapter, createMockAdapter } from "../src/api.js";

/** In-memory stand-in for the browser storage (quota / access failures can be simulated). */
function fakeStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
    data,
  };
}

describe("Cmd+K model preference (ask and edit share one choice)", () => {
  it("defaults to follow-the-host, remembers an explicit choice, and can switch back", () => {
    const store = fakeStorage();
    expect(loadInlineModelPreference(store)).toBeNull();
    expect(saveInlineModelPreference({ provider: "qoder", model: "gmodel_latest" }, store)).toBe(true);
    expect(loadInlineModelPreference(store)).toEqual({ provider: "qoder", model: "gmodel_latest" });
    expect(sameModel(loadInlineModelPreference(store), { provider: "qoder", model: "gmodel_latest" })).toBe(true);
    expect(sameModel(loadInlineModelPreference(store), { provider: "qoder", model: "other" })).toBe(false);
    saveInlineModelPreference(null, store);
    expect(loadInlineModelPreference(store)).toBeNull();
    expect(store.data.size).toBe(0);
  });

  it("never breaks when storage is blocked, full or holds garbage", () => {
    const throwing = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("QuotaExceeded"); }, removeItem: () => { throw new Error("denied"); } };
    expect(loadInlineModelPreference(throwing)).toBeNull();
    expect(saveInlineModelPreference({ provider: "a", model: "b" }, throwing)).toBe(false);
    expect(loadInlineModelPreference(undefined)).toBeNull();
    const garbage = fakeStorage({ "dsh-doc-studio.inline-model": "{not json" });
    expect(loadInlineModelPreference(garbage)).toBeNull();
    const partial = fakeStorage({ "dsh-doc-studio.inline-model": JSON.stringify({ provider: "a" }) });
    expect(loadInlineModelPreference(partial)).toBeNull();
    expect(modelLabel({ provider: "a", model: "b" })).toBe("a/b");
    expect(modelLabel({ provider: "a", model: "b", label: "Fast" })).toBe("Fast · a/b");
  });
});

describe("inline model list contract (GET /api/doc-studio/inline-models)", () => {
  it("mock: host default first, and the chosen route is sent exactly as chosen", async () => {
    const adapter = createMockAdapter(undefined, 0);
    const list = await adapter.listInlineModels();
    expect(list.current).toMatchObject({ provider: "mock", model: "mock-inline-1" });
    expect(list.models[0]).toEqual(list.current);
    const metas: unknown[] = [];
    await adapter.streamInlineEdit({ mode: "ask", fileKind: "md", instruction: "?", selection: "x", prefixContext: "", suffixContext: "", provider: "mock", model: "mock-fast" }, { onMeta: (m) => metas.push(m), onDelta: () => {} }, new AbortController().signal);
    expect(metas).toEqual([{ backend: "dsh", model: "mock-fast", provider: "mock" }]);
  });

  it("http: GET carries credentials and the meta frame's provider is forwarded", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      const body = String(input).endsWith("inline-models")
        ? JSON.stringify({ ok: true, default: { backend: "dsh", provider: "p", model: "m", label: "p/m" }, models: [{ provider: "p", model: "m" }], unavailable: [] })
        : 'event: meta\ndata: {"backend":"dsh","provider":"p","model":"m"}\n\nevent: done\ndata: {"fullText":"ok","backend":"dsh","model":"m"}\n\n';
      return new Response(body, { status: 200, headers: { "content-type": init?.headers ? "application/json" : "text/event-stream" } });
    }) as unknown as typeof fetch;
    const adapter = createHttpAdapter({ baseURI: "http://h/", fetchImpl, latencyMs: 0 });
    const list = await adapter.listInlineModels();
    expect(list.models).toHaveLength(1);
    expect(list.current).toEqual({ provider: "p", model: "m", label: "p/m" });
    expect(calls[0]!.url).toBe("http://h/api/doc-studio/inline-models");
    expect(calls[0]!.init.credentials).toBe("include");
    const metas: unknown[] = [];
    await adapter.streamInlineEdit({ mode: "edit", fileKind: "md", instruction: "i", selection: "s", prefixContext: "", suffixContext: "", provider: "p", model: "m" }, { onMeta: (m) => metas.push(m), onDelta: () => {} }, new AbortController().signal);
    expect(metas).toEqual([{ backend: "dsh", model: "m", provider: "p" }]);
    const sent = JSON.parse(String(calls[1]!.init.body)) as { provider: string; model: string };
    expect(sent).toMatchObject({ provider: "p", model: "m" });
  });
});
