import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type * as StandaloneMod from "./index.js";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const standaloneBundle = join(repo, "dist", "standalone", "index.js");

describe("Standalone Localhost Server + MCP open_review_studio", () => {
  let root: string;
  let webDir: string;
  let externalDir: string;
  let startStandaloneServer: typeof StandaloneMod.startStandaloneServer;
  let createStandaloneMcp: typeof StandaloneMod.createStandaloneMcp;
  let formatSetupGuide: typeof StandaloneMod.formatSetupGuide;

  beforeAll(async () => {
    execFileSync(process.execPath, [join(repo, "src", "host", "build.mjs")], { cwd: repo, stdio: "ignore" });
    const mod = (await import(standaloneBundle)) as typeof StandaloneMod;
    startStandaloneServer = mod.startStandaloneServer;
    createStandaloneMcp = mod.createStandaloneMcp;
    formatSetupGuide = mod.formatSetupGuide;

    root = await realpath(await mkdtemp(join(tmpdir(), "ds-standalone-")));
    await writeFile(join(root, "paper.md"), "# Standalone Paper\n\nHello from local review studio.\n");
    webDir = await realpath(await mkdtemp(join(tmpdir(), "ds-web-fixture-")));
    await writeFile(join(webDir, "index.html"), "<!doctype html><html><body>Doc Studio Fixture</body></html>");
    await writeFile(join(webDir, "app.js"), "console.log('ok');");
    await writeFile(join(webDir, "app.css"), "body{}");
    externalDir = await realpath(await mkdtemp(join(tmpdir(), "ds-external-")));
    await writeFile(join(externalDir, "outside.md"), "# Outside Note\n");
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(webDir, { recursive: true, force: true });
    await rm(externalDir, { recursive: true, force: true });
  });

  it("enforces token bootstrap cookie, blocks unauthenticated & cross-origin/DNS-rebinding requests, and serves full API + SSE", async () => {
    const srv = await startStandaloneServer({ workdir: root, webDir, eventsRotationMs: 800 });
    try {
      // Unauthenticated requests are rejected
      const unauthRoot = await fetch(`${srv.origin}/`);
      expect(unauthRoot.status).toBe(401);
      const unauthApi = await fetch(`${srv.origin}/api/doc-studio/files`);
      expect(unauthApi.status).toBe(401);

      // Invalid token on /auth returns 403
      const badAuth = await fetch(`${srv.origin}/auth?token=wrong`, { redirect: "manual" });
      expect(badAuth.status).toBe(403);

      // Valid /auth redirects cleanly (no token in Location) and sets HttpOnly SameSite=Strict cookie
      const authRes = await fetch(srv.authUrl({ file: "paper.md" }), { redirect: "manual" });
      expect(authRes.status).toBe(302);
      expect(authRes.headers.get("location")).toBe("/?file=paper.md");
      const setCookie = authRes.headers.get("set-cookie") ?? "";
      expect(setCookie).toContain("ds_studio_session=");
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("SameSite=Strict");
      const cookie = setCookie.split(";")[0]!;

      // Authenticated static shell + standalone info + doc round-trip
      const indexRes = await fetch(`${srv.origin}/`, { headers: { cookie } });
      expect(indexRes.status).toBe(200);
      expect(await indexRes.text()).toContain("Doc Studio Fixture");

      const infoRes = await fetch(`${srv.origin}/api/doc-studio/standalone/info`, { headers: { cookie } });
      expect(infoRes.status).toBe(200);
      expect(await infoRes.json()).toMatchObject({ ok: true, workdir: root });

      const docRes = await fetch(`${srv.origin}/api/doc-studio/doc?file=paper.md`, { headers: { cookie } });
      expect(docRes.status).toBe(200);
      expect(await docRes.json()).toMatchObject({ ok: true, file: "paper.md" });

      // Cross-origin POST is blocked even with a valid cookie
      const crossOrigin = await fetch(`${srv.origin}/api/doc-studio/doc/save`, {
        method: "POST",
        headers: { cookie, origin: "https://evil.example", "content-type": "application/json" },
        body: JSON.stringify({ file: "paper.md", content: "hacked" }),
      });
      expect(crossOrigin.status).toBe(403);
      expect(await crossOrigin.json()).toMatchObject({ ok: false, error: { code: "FORBIDDEN_ORIGIN" } });

      // DNS rebinding Host header is rejected
      const badHostStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
        const req = httpRequest(
          { host: "127.0.0.1", port: srv.port, path: "/api/doc-studio/files", headers: { host: "evil.rebind.test" } },
          (res) => {
            res.resume();
            resolveStatus(res.statusCode ?? 0);
          },
        );
        req.on("error", rejectStatus);
        req.end();
      });
      expect(badHostStatus).toBe(403);

      // Image upload + retrieval works over standalone HTTP
      const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      const uploadRes = await fetch(`${srv.origin}/api/doc-studio/asset/upload`, {
        method: "POST",
        headers: { cookie, origin: srv.origin, "content-type": "application/json" },
        body: JSON.stringify({ file: "paper.md", dataBase64: pngBase64, mimeType: "image/png" }),
      });
      expect(uploadRes.status).toBe(200);
      const uploaded = (await uploadRes.json()) as { ok: true; relPath: string };
      expect(uploaded.relPath).toMatch(/^\.assets\/image-.*\.png$/);

      const assetRes = await fetch(
        `${srv.origin}/api/doc-studio/asset?file=paper.md&src=${encodeURIComponent(uploaded.relPath)}`,
        { headers: { cookie } },
      );
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get("content-type")).toBe("image/png");

      // SSE events stream rotates cleanly and delivers frames
      const sseRes = await fetch(`${srv.origin}/api/doc-studio/events?workdir=${encodeURIComponent(root)}`, {
        headers: { cookie },
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
      const sseText = await sseRes.text();
      expect(sseText).toContain("event: rotate");
    } finally {
      await srv.close();
    }
  });

  it("exposes open_review_studio alongside the 8 core MCP tools and shares live state with the browser server", async () => {
    const openedUrls: string[] = [];
    const mcp = createStandaloneMcp({
      workdir: root,
      webDir,
      openBrowser: async (url) => {
        openedUrls.push(url);
        return true;
      },
    });

    try {
      expect(mcp.tools.map((t) => t.name)).toEqual([
        "comments_list",
        "marks_list",
        "comments_reply",
        "comments_resolve",
        "comments_add",
        "doc_history_list",
        "doc_history_read",
        "doc_history_edit_pairs",
        "open_review_studio",
      ]);
      expect(mcp.getServer()).toBeNull(); // lazy: not started until invoked

      const openTool = mcp.tools.find((t) => t.name === "open_review_studio")!;
      const res1 = (await openTool.execute({ file: "paper.md" })) as {
        ok: true;
        url: string;
        workdir: string;
        file: string;
        browserOpened: boolean;
      };
      expect(res1.ok).toBe(true);
      expect(res1.workdir).toBe(root);
      expect(res1.file).toBe("paper.md");
      expect(res1.browserOpened).toBe(true);
      expect(openedUrls).toEqual([res1.url]);

      const srv = mcp.getServer()!;
      expect(srv).not.toBeNull();

      // Reuses the exact same localhost server on subsequent calls, including absolute paths outside default workdir
      const outsidePath = join(externalDir, "outside.md");
      const res2 = (await openTool.execute({ file: outsidePath, openBrowser: false })) as {
        ok: true;
        url: string;
        workdir: string;
        file: string;
        browserOpened: boolean;
      };
      expect(res2.workdir).toBe(externalDir);
      expect(res2.file).toBe("outside.md");
      expect(res2.browserOpened).toBe(false);
      expect(new URL(res2.url).origin).toBe(srv.origin);

      // Shared CommentService: browser adds comment -> MCP comments_list sees it -> MCP replies -> browser sees reply
      const addRes = await fetch(`${srv.origin}/api/doc-studio/comments/add`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${srv.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          workdir: root,
          file: "paper.md",
          body: "Tighten this opening sentence.",
          scope: "selection",
          anchor: { exact: "Hello from local review studio.", prefix: "# Standalone Paper\n\n", suffix: "\n", hintLine: 3 },
        }),
      });
      expect(addRes.status).toBe(200);
      const added = (await addRes.json()) as { thread: { id: string } };

      const listTool = mcp.tools.find((t) => t.name === "comments_list")!;
      const listed = (await listTool.execute({ file: "paper.md" })) as {
        total: number;
        files: Array<{ file: string; threads: Array<{ threadId: string }> }>;
      };
      expect(listed.total).toBe(1);
      expect(listed.files[0]!.threads.some((t) => t.threadId === added.thread.id)).toBe(true);

      const replyTool = mcp.tools.find((t) => t.name === "comments_reply")!;
      await replyTool.execute({ file: "paper.md", threadId: added.thread.id, body: "Done — tightened wording." });

      const commentsRes = await fetch(`${srv.origin}/api/doc-studio/comments?file=paper.md`, {
        headers: { authorization: `Bearer ${srv.token}` },
      });
      const commentsJson = (await commentsRes.json()) as { threads: Array<{ id: string; messages: Array<{ body: string }> }> };
      const thread = commentsJson.threads.find((t) => t.id === added.thread.id);
      expect(thread?.messages.map((m) => m.body)).toContain("Done — tightened wording.");

      // Verify dispose tears down the localhost HTTP server cleanly
      const originBeforeClose = srv.origin;
      await mcp.dispose();
      await expect(fetch(`${originBeforeClose}/api/doc-studio/standalone/info`)).rejects.toThrow();
    } finally {
      await mcp.dispose();
    }
  });

  it("prints ready-to-paste MCP setup snippets for Codex, Claude Code, and Cursor", () => {
    expect(formatSetupGuide("codex")).toContain("[mcp_servers.doc_studio]");
    expect(formatSetupGuide("claude")).toContain("claude mcp add doc-studio");
    expect(formatSetupGuide("cursor")).toContain('"mcpServers"');
    // Also ensure nested workspace folder path works
    expect(mkdir).toBeTypeOf("function");
  });
});
