import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InlineBlockCommentAdapter, extensionOf } from "../src/comments/adapters/inline.js";
import { SidecarJsonAdapter } from "../src/comments/adapters/sidecar.js";
import { FuzzyAnchorEngine, createTextQuoteAnchor } from "../src/comments/anchor.js";
import type { CommentThread } from "../src/comments/schema.js";

const engine = new FuzzyAnchorEngine();

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ds-adapters-"));
});
afterEach(async () => {
  await import("node:fs/promises").then((fs) => fs.rm(dir, { recursive: true, force: true }));
});

function thread(id: string, doc: string, from: number, to: number, body = "please clarify"): CommentThread {
  return {
    id,
    file: "doc.md",
    scope: "selection",
    anchor: createTextQuoteAnchor(doc, from, to),
    status: "open",
    messages: [{ id: `m_${id}`, author: "user", role: "human", body, createdAt: "2026-11-30T00:00:00.000Z" }],
    updatedAt: "2026-11-30T00:00:00.000Z",
  };
}

describe("SidecarJsonAdapter", () => {
  it("round-trips threads without touching the document", async () => {
    const sidecar = new SidecarJsonAdapter(dir);
    const doc = "# T\n\nBody with `code` and $x^2$.\n";
    const t = thread("c_1", doc, doc.indexOf("Body"), doc.indexOf("Body") + 4);
    await sidecar.save("docs/paper.md", doc, [t]);
    expect(sidecar.pathFor("docs/paper.md")).toBe(join(dir, ".ds-comments", "docs/paper.md.json"));
    const loaded = await sidecar.load("docs/paper.md", doc);
    expect(loaded).toEqual([t]);
    expect(await readFile(join(dir, ".ds-comments/docs/paper.md.json"), "utf8")).toContain('"version": 1');
  });

  it("returns [] for a missing or malformed sidecar", async () => {
    const sidecar = new SidecarJsonAdapter(dir);
    expect(await sidecar.load("none.md", "")).toEqual([]);
    await import("node:fs/promises").then((fs) => fs.mkdir(join(dir, ".ds-comments"), { recursive: true }));
    await writeFile(join(dir, ".ds-comments/bad.md.json"), "{not json");
    expect(await sidecar.load("bad.md", "")).toEqual([]);
  });
});

describe("InlineBlockCommentAdapter (.md)", () => {
  const md = ["# Title", "", "First paragraph with **bold** text.", "", "```js", "const fenced = true;", "```", "", "Second paragraph.", ""].join("\n");

  it("inserts a standalone whole-line block directly above the paragraph", async () => {
    const adapter = new InlineBlockCommentAdapter();
    const t = engine.resolveThread(thread("c_1", md, md.indexOf("Second"), md.indexOf("Second") + 6), md);
    const rendered = await adapter.save("doc.md", md, [t]);
    const text = rendered.updatedDocText!;
    const lines = text.split("\n");
    const at = lines.findIndex((l) => l.includes("@ds-comment:start"));
    expect(lines[at + 3]).toContain("Second paragraph.");
    expect(lines[at]).toMatch(/^<!-- @ds-comment:start id="c_1" status="open"/);
    expect(lines[at + 1]).toContain("please clarify");
    expect(lines[at + 2]).toBe('<!-- @ds-comment:end id="c_1" -->');
    // Nothing else changed.
    expect(adapter.strip(text)).toBe(md);
    // Round trip.
    const parsed = await adapter.load("doc.md", text);
    expect(parsed[0]).toMatchObject({ id: "c_1", status: "open", anchor: { exact: "Second" } });
    expect(parsed[0]!.messages[0]).toMatchObject({ author: "user", role: "human", body: "please clarify" });
  });

  it("never inserts inside a fenced code block", async () => {
    const adapter = new InlineBlockCommentAdapter();
    const t = engine.resolveThread(thread("c_2", md, md.indexOf("const fenced"), md.indexOf("const fenced") + 5), md);
    const text = (await adapter.save("doc.md", md, [t])).updatedDocText!;
    const lines = text.split("\n");
    const at = lines.findIndex((l) => l.includes("@ds-comment:start"));
    expect(lines[at + 3]).toBe("```js");
    expect(adapter.strip(text)).toBe(md);
  });

  it("escapes quotes / angle brackets / newlines in attributes and bodies", async () => {
    const adapter = new InlineBlockCommentAdapter();
    const t = engine.resolveThread(thread("c_3", md, md.indexOf("First"), md.indexOf("First") + 5, 'line one\nline "two" <b>'), md);
    const text = (await adapter.save("doc.md", md, [t])).updatedDocText!;
    const parsed = await adapter.load("doc.md", text);
    expect(parsed[0]!.messages[0]!.body).toBe('line one\nline "two" <b>');
    expect(adapter.strip(text)).toBe(md);
  });
});

describe("InlineBlockCommentAdapter (.tex)", () => {
  const tex = [
    "\\documentclass{article}",
    "\\begin{document}",
    "",
    "The model uses $\\theta_i$ as defined above.",
    "",
    "\\begin{verbatim}",
    "raw % text with $dollar$",
    "\\end{verbatim}",
    "",
    "\\end{document}",
    "",
  ].join("\n");

  it("only emits whole-line % comments above the paragraph (never a mid-line %)", async () => {
    const adapter = new InlineBlockCommentAdapter();
    const t = engine.resolveThread({ ...thread("c_9", tex, tex.indexOf("$\\theta_i$"), tex.indexOf("$\\theta_i$") + 10), file: "paper.tex" }, tex);
    const text = (await adapter.save("paper.tex", tex, [t])).updatedDocText!;
    const lines = text.split("\n");
    const at = lines.findIndex((l) => l.includes("@ds-comment:start"));
    expect(lines[at]).toMatch(/^% @ds-comment:start id="c_9"/);
    expect(lines[at + 1]).toMatch(/^% \[m_c_9\|human\|2026-11-30T00:00:00.000Z\|user\] please clarify$/);
    expect(lines[at + 2]).toBe('% @ds-comment:end id="c_9"');
    expect(lines[at + 3]).toBe("The model uses $\\theta_i$ as defined above.");
    // Every inserted line is a comment-only line.
    for (const line of lines.slice(at, at + 3)) expect(line.startsWith("% ")).toBe(true);
    const parsed = await adapter.load("paper.tex", text);
    expect(parsed[0]!.anchor!.exact).toBe("$\\theta_i$");
  });

  it("never inserts inside verbatim/lstlisting/minted", async () => {
    const adapter = new InlineBlockCommentAdapter();
    const t = engine.resolveThread({ ...thread("c_10", tex, tex.indexOf("raw % text"), tex.indexOf("raw % text") + 5), file: "paper.tex" }, tex);
    const text = (await adapter.save("paper.tex", tex, [t])).updatedDocText!;
    const lines = text.split("\n");
    const at = lines.findIndex((l) => l.includes("@ds-comment:start"));
    expect(lines[at + 3]).toBe("\\begin{verbatim}");
    expect(adapter.strip(text)).toBe(tex);
  });

  it("extensionOf distinguishes formats", () => {
    expect(extensionOf("a.md")).toBe(".md");
    expect(extensionOf("a.TEX")).toBe(".tex");
    expect(extensionOf("a.txt")).toBe("");
  });
});
