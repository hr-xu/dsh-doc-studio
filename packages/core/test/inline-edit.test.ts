import { describe, expect, it } from "vitest";
import {
  ReplacementTagStreamParser,
  buildInlineEditMessages,
  parseReplacement,
  stripOneFence,
  type InlineEditPromptInput,
  type InlineMessage,
} from "../src/inline-edit/prompts.js";
import { ByokError, createByokClient, isByokConfigured, resolveByokApiKey } from "../src/inline-edit/byok-client.js";

const base: InlineEditPromptInput = {
  mode: "edit",
  fileKind: "tex",
  instruction: "make it more academic",
  selection: "The model uses $\\theta_i$ as in \\cite{ref1} (see \\label{eq:loss}).",
  prefixContext: "Prior paragraph.\n",
  suffixContext: "\nFollowing paragraph.",
};

describe("buildInlineEditMessages", () => {
  it("edit (.tex): isolates context, demands only <replacement>, protects cite/label/ref", () => {
    const [system, user] = buildInlineEditMessages(base) as [InlineMessage, InlineMessage];
    expect(system.role).toBe("system");
    expect(system.content).toContain("<replacement>");
    expect(system.content).toMatch(/\\label\{/);
    expect(system.content).toMatch(/\\cite\{/);
    expect(system.content).toMatch(/\\ref\{/);
    expect(system.content).toMatch(/\\usepackage/);
    expect(system.content).toMatch(/No explanation/);
    expect(user.role).toBe("user");
    expect(user.content).toContain("<prefix_context>\nPrior paragraph.\n</prefix_context>");
    expect(user.content).toContain(`<selection>\n${base.selection}\n</selection>`);
    expect(user.content).toContain("<suffix_context>");
    expect(user.content).toContain(`<instruction>\n${base.instruction}\n</instruction>`);
  });

  it("edit (.md): keeps headings, lists, links and math delimiters", () => {
    const [system] = buildInlineEditMessages({ ...base, fileKind: "md", mode: "edit" }) as [InlineMessage];
    expect(system.content).toMatch(/heading levels/);
    expect(system.content).toMatch(/link targets/);
    expect(system.content).toContain("$$...$$");
    expect(system.content).not.toMatch(/\\usepackage/);
  });

  it("ask: read-only, no <replacement> output, answers in Markdown with math", () => {
    const [system, user] = buildInlineEditMessages({ ...base, mode: "ask" }) as [InlineMessage, InlineMessage];
    expect(system.content).toMatch(/do NOT emit <replacement>/);
    expect(system.content).toContain("$$...$$");
    expect(user.content).toContain("<selection>");
  });
});

describe("ReplacementTagStreamParser", () => {
  const collect = (chunks: string[]) => {
    const parser = new ReplacementTagStreamParser();
    let out = "";
    for (const chunk of chunks) out += parser.push(chunk);
    return out + parser.finish();
  };

  it("strips the shell across arbitrary fragment boundaries (even inside the tags)", () => {
    const full = "Sure!<replacement>\nLine one\nLine < two.\n</replacement>\nHope this helps!";
    const chars = [...full];
    expect(collect(chars)).toBe("Line one\nLine < two.\n");
    expect(collect([full])).toBe("Line one\nLine < two.\n");
    expect(collect(["<rep", "lacement>", "正文", "</replace", "ment>", "trailing"])).toBe("正文");
  });

  it("releases a '<' that is not the closing tag and swallows the single newline after the open tag", () => {
    expect(collect(["<replacement>x = a < b and <b>bold</b>", "</replacement>"])).toBe("x = a < b and <b>bold</b>");
    expect(collect(["<replacement>```latex\nA\n```</replacement>"])).toBe("```latex\nA\n```");
  });

  it("falls back to the whole text minus one outer fence when the tag never came", () => {
    expect(collect(["Okay, here is a fix:\n", "```md\nFixed **text**\n"])).toBe("Okay, here is a fix:\n```md\nFixed **text**\n");
    expect(collect(["```\nFixed **text**\n```"])).toBe("Fixed **text**");
    expect(collect(["~~~tex\nPlain\n~~~\n"])).toBe("Plain");
    expect(stripOneFence("```\na\nb\n")).toBe("a\nb");
    expect(stripOneFence("plain text")).toBe("plain text");
  });

  it("parseReplacement is the non-streaming equivalent", () => {
    expect(parseReplacement("<replacement>\nA\n</replacement>\nnoise")).toBe("A\n");
    expect(parseReplacement("<replacement>Q</replacement>")).toBe("Q");
  });
});

describe("createByokClient", () => {
  const sse = (parts: string[]) => parts.map((data) => `data: ${data}\n\n`).join("");

  it("parses OpenAI-compatible SSE deltas across split chunks", async () => {
    const bodies: unknown[] = [];
    const fetchImpl = (async (url: string | URL, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      expect(String(url)).toBe("https://api.example.com/v1/chat/completions");
      expect((init.headers as Record<string, string>).authorization).toBe("Bearer sk-test");
      const text = sse([
        '{"choices":[{"delta":{"role":"assistant"}}]}',
        '{"choices":[{"delta":{"content":"Hel"}}]}',
        '{"choices":[{"delta":{"content":"lo "}}]}',
        '{"choices":[{"delta":{"content":"世界"}}]}',
        "[DONE]",
      ]);
      // Split the body at awkward byte boundaries.
      const bytes = new TextEncoder().encode(text);
      const chunks = [bytes.slice(0, 37), bytes.slice(37, 90), bytes.slice(90)];
      const body = new ReadableStream<Uint8Array>({ start: (c) => { for (const ch of chunks) c.enqueue(ch); c.close(); } });
      return new Response(body, { status: 200 });
    }) as unknown as typeof fetch;
    const client = createByokClient({ baseURL: "https://api.example.com/v1/", apiKey: "sk-test", model: "gpt-x", fetchImpl });
    const out: string[] = [];
    for await (const d of client({ messages: [{ role: "user", content: "hi" }], signal: new AbortController().signal })) out.push(d);
    expect(out.join("")).toBe("Hello 世界");
    expect(bodies[0]).toMatchObject({ model: "gpt-x", stream: true, messages: [{ role: "user", content: "hi" }] });
  });

  it("surfaces HTTP errors without leaking the key and ignores non-JSON keep-alives", async () => {
    const fetchImpl = (async () => new Response("unauthorized sk-test-should-not-leak", { status: 401 })) as unknown as typeof fetch;
    const client = createByokClient({ baseURL: "http://x", apiKey: "sk-test-should-not-leak", model: "m", fetchImpl });
    const error = await client({ messages: [], signal: new AbortController().signal })[Symbol.asyncIterator]().next().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ByokError);
    expect((error as ByokError).status).toBe(401);
    expect((error as Error).message).not.toContain("sk-test-should-not-leak");
    const keepAlive = (async () => new Response(sse([": keep-alive", '{"choices":[{"delta":{"content":"ok"}}]}', "[DONE]"]), { status: 200 })) as unknown as typeof fetch;
    const chunks: string[] = [];
    for await (const d of createByokClient({ baseURL: "http://x", model: "m", fetchImpl: keepAlive })({ messages: [], signal: new AbortController().signal })) chunks.push(d);
    expect(chunks).toEqual(["ok"]);
  });

  it("propagates abort immediately and reads the key from config or env", async () => {
    const controller = new AbortController();
    const fetchImpl = (async (_url: unknown, init: RequestInit) => {
      const signal = init.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      });
    }) as unknown as typeof fetch;
    const client = createByokClient({ baseURL: "http://x", model: "m", fetchImpl });
    const pending = client({ messages: [], signal: controller.signal })[Symbol.asyncIterator]().next();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(resolveByokApiKey({}, { DSH_DOC_STUDIO_API_KEY: "env-key" })).toBe("env-key");
    expect(resolveByokApiKey({ byok: { apiKey: "cfg" } }, { DSH_SECRET_DOC_STUDIO_API_KEY: "env" })).toBe("cfg");
    expect(isByokConfigured({ byok: { baseURL: "http://x", model: "m" } }, { DSH_SECRET_DOC_STUDIO_API_KEY: "k" })).toBe(true);
    expect(isByokConfigured({ byok: { baseURL: "http://x", model: "m" } })).toBe(false);
  });
});

describe("highlighter marks in the Cmd+K prompt", () => {
  const marks = [
    { kind: "note" as const, quote: "40 requests", startLine: 6, endLine: 6, insideSelection: false, note: "sample size matters" },
    { kind: "keep" as const, quote: "We suggest rolling out now.", startLine: 3, endLine: 3, insideSelection: true },
  ];

  it("edit: lists marks strongest kind first with the strict rules, inside the user turn", () => {
    const [system, user] = buildInlineEditMessages({ ...base, fileKind: "md", marks }) as [InlineMessage, InlineMessage];
    expect(system.content).toContain("Human highlighter marks (strict)");
    expect(system.content).toMatch(/"keep" passages are protected/);
    expect(user.content).toContain("<doc_studio_marks>");
    const block = user.content.slice(user.content.indexOf("<doc_studio_marks>"));
    expect(block.indexOf("[keep] L3 (inside the selection)")).toBeLessThan(block.indexOf("[note] L6"));
    expect(block).toContain("note: sample size matters");
    expect(block.indexOf("</doc_studio_marks>")).toBeLessThan(user.content.indexOf("<instruction>"));
  });

  it("ask: carries the marks read-only; without marks nothing is added", () => {
    const [system, user] = buildInlineEditMessages({ ...base, mode: "ask", marks }) as [InlineMessage, InlineMessage];
    expect(system.content).toContain("do NOT emit <replacement>");
    expect(system.content).toContain("Human highlighter marks (strict)");
    expect(user.content).toContain("<doc_studio_marks>");
    const plain = buildInlineEditMessages(base) as [InlineMessage, InlineMessage];
    expect(plain[0].content).not.toContain("highlighter");
    expect(plain[1].content).not.toContain("doc_studio_marks");
  });
});
