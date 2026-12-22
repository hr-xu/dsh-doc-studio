// @vitest-environment node
import { describe, expect, it } from "vitest";
import { buildAnchor, resolveAnchor } from "../src/anchor.js";
import { envTex, extractTexMacros, renderKatex, scanMath } from "../src/extensions/math-preview.js";
import { layoutRail } from "../src/components/rail-layout.js";
import { SAMPLE_MD, SAMPLE_TEX } from "../src/samples.js";
import { buildPointer } from "../src/pointer.js";
import { createHttpAdapter } from "../src/api.js";

describe("createHttpAdapter URL seam", () => {
  it("resolves exact /api/doc-studio/* paths against DSH baseURI", async () => {
    const seen: string[] = [];
    const adapter = createHttpAdapter({
      baseURI: "dsh-app://app/index.html",
      fetchImpl: (async (input: RequestInfo | URL) => {
        seen.push(String(input));
        return new Response(JSON.stringify({ ok: true, files: ["a.md"], workdir: "/w", baselineHash: "h" }), { status: 200 });
      }) as typeof fetch,
    });
    await adapter.listFiles("/w");
    await adapter.saveDoc("/w", "a.md", "# hi");
    expect(seen).toEqual([
      "dsh-app://app/api/doc-studio/files?workdir=%2Fw",
      "dsh-app://app/api/doc-studio/doc/save",
    ]);
  });
});

describe("scanMath anti-swallow rules", () => {
  it("inline $…$ never crosses a line break (a stray $ cannot eat the document)", () => {
    const doc = "Price is $5 and $6 today.\n\nNext paragraph stays plain $x\n\nThird paragraph with $y$ math.\n";
    const spans = scanMath(doc, 0, doc.length, "md");
    expect(spans.map((s) => s.tex)).toEqual(["y"]);
    expect(spans.every((s) => !s.display)).toBe(true);
  });

  it("block $$ aborts at a blank line unless the closer follows", () => {
    const ok = "Intro\n$$\na + b\n\n$$\nafter";
    const bad = "Intro\n$$\na + b\n\nsome text\n\n$$\nafter";
    expect(scanMath(ok, 0, ok.length, "md").map((s) => s.tex.trim())).toEqual(["a + b"]);
    expect(scanMath(bad, 0, bad.length, "md")).toEqual([]);
  });

  it("skips fenced code and renders $$ / \\(…\\) in the sample markdown", () => {
    const doc = "```md\n$not math$\n```\n\nInline \\(a^2\\) and $$\nE = mc^2\n$$\n";
    const spans = scanMath(doc, 0, doc.length, "md");
    expect(spans.map((s) => s.tex)).toEqual(["a^2", "\nE = mc^2\n"]);
  });

  it("renders equation/align environments in .tex and skips comment lines", () => {
    const spans = scanMath(SAMPLE_TEX, 0, SAMPLE_TEX.length, "tex");
    expect(spans.length).toBeGreaterThanOrEqual(4);
    const envs = spans.filter((s) => s.env).map((s) => s.env);
    expect(envs).toEqual(["equation", "align"]);
    expect(spans.some((s) => s.tex.includes("aligned"))).toBe(true);
    const commented = "% $x$\nreal $y$\n";
    expect(scanMath(commented, 0, commented.length, "tex").map((s) => s.tex)).toEqual(["y"]);
  });

  it("finds the sample markdown math (inline + block)", () => {
    const spans = scanMath(SAMPLE_MD, 0, SAMPLE_MD.length, "md");
    expect(spans.filter((s) => s.display).length).toBe(2);
    expect(spans.filter((s) => !s.display).length).toBeGreaterThanOrEqual(4);
  });

  it("handles spaced .tex inline math, inline % comments with \\begin{comment}, single-line verbatim, and custom macros", () => {
    const tex = [
      "\\newcommand{\\R}{\\mathbb{R}}",
      "\\DeclareMathOperator*{\\myarg}{arg\\,min}",
      "Text % \\begin{comment} should not swallow rest of doc",
      "Single line \\begin{comment}ignored $a$\\end{comment} then $ x + y = z $ and $\\R^d$.",
      "\\begin{multline}",
      "  \\myarg_x f(x) \\notag",
      "\\end{multline}",
    ].join("\n");
    const spans = scanMath(tex, 0, tex.length, "tex");
    expect(spans.slice(0, 2).map((s) => s.tex.trim())).toEqual(["x + y = z", "\\R^d"]);
    expect(spans[2]!.display).toBe(true);
    expect(spans[2]!.tex).toContain("\\myarg_x f(x)");
    expect(spans[2]!.tex).not.toContain("\\notag");
    const macros = extractTexMacros(tex);
    expect(macros["\\R"]).toBe("\\mathbb{R}");
    expect(macros["\\myarg"]).toBe("\\operatorname*{arg\\,min}");
    const html = renderKatex("\\myarg_x \\R^d + \\bm{v}", false, macros);
    expect(html).not.toContain("katex-error");
    expect(envTex("alignat", "{2}\n  a &= b")).not.toContain("{2}");
  });
});

describe("text-quote anchoring", () => {
  it("captures prefix/suffix and round-trips exactly", () => {
    const doc = "前文".repeat(60) + "目标片段" + "后文".repeat(60);
    const { anchor, range } = buildAnchor(doc, 120, 124);
    expect(anchor.prefix.length).toBe(48);
    expect(anchor.suffix.length).toBe(48);
    expect(anchor.hintStartLine).toBe(1);
    expect(resolveAnchor(doc, anchor)).toEqual(range);
  });

  it("falls back to exact + hint and marks drifted context as orphaned only when exact is gone", () => {
    const { anchor } = buildAnchor("abc target def", 4, 10);
    expect(resolveAnchor("xyz target def", anchor)?.from).toBe(4);
    expect(resolveAnchor("nothing here", anchor)).toBeUndefined();
  });
});

describe("rail greedy layout", () => {
  const heights = new Map([
    ["a", 50],
    ["b", 50],
    ["c", 50],
  ]);
  it("pushes overlapping cards down", () => {
    const { tops } = layoutRail({ items: [{ id: "a", y: 10, above: false }, { id: "b", y: 20, above: false }, { id: "c", y: 400, above: false }], heights, activeId: null, gap: 10 });
    expect(tops.get("a")).toBe(10);
    expect(tops.get("b")).toBe(70);
    expect(tops.get("c")).toBe(400);
  });
  it("moves the active card down when its preceding cards cannot fit above it", () => {
    const { tops } = layoutRail({ items: [{ id: "a", y: 10, above: false }, { id: "b", y: 40, above: false }, { id: "c", y: 60, above: false }], heights, activeId: "c", gap: 10 });
    expect([...tops]).toEqual([["a", 0], ["b", 60], ["c", 120]]);
  });
});

describe("composer pointer", () => {
  it("lists thread ids with one-line summaries", () => {
    const pointer = buildPointer({
      workdir: "w",
      file: "docs/a.md",
      threads: [
        { id: "c_1", file: "docs/a.md", scope: "selection", status: "open", resolvedRange: { from: 0, to: 1, startLine: 3, endLine: 4 }, messages: [{ id: "m", author: "user", role: "human", body: "fix me", createdAt: "" }], updatedAt: "" },
      ],
    });
    expect(pointer.text).toContain("`c_1` (L3–L4): fix me");
    expect(pointer.text).toContain("comments_list");
    expect(pointer.summary.label).toBe("批注 ×1");
  });

  it("keeps the initial question, original excerpt and follow-up together", () => {
    const pointer = buildPointer({ workdir: "/docs", file: "report.md", revision: "rev-1", threads: [{
      id: "c_2", file: "report.md", scope: "selection", status: "open", updatedAt: "", orphaned: true,
      anchor: { exact: "75%", prefix: "", suffix: "" }, messages: [
        { id: "first", author: "user", role: "human", body: "分母是什么？", createdAt: "" },
        { id: "reply", author: "user", role: "human", body: "尤其想看测试集", createdAt: "" },
      ],
    }] });
    for (const text of ["分母是什么？", "尤其想看测试集", "原文：75%", "rev-1", "原文位置已变化", "保留文档原文"]) expect(pointer.text).toContain(text);
    expect(pointer.summary.body).toBe("分母是什么？");
  });
});
