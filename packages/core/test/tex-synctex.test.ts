import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SyncTexStore,
  TexCompiler,
  alignPdfSelectionToTex,
  detectToolchains,
  findEnclosingTexEnv,
  forwardSync,
  inverseSyncPoint,
} from "../src/tex/index.js";

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("LaTeX-aware PDF selection alignment & environment detection", () => {
  const sample = [
    "\\section{Method}",
    "Our \\textbf{modular retrieval} strategy~\\cite{vaswani2017attention} cuts latency cleanly.",
    "\\begin{equation}",
    "  \\mathcal{L}(\\theta) = \\sum_{i=1}^{N} \\ell_i",
    "  \\label{eq:loss}",
    "\\end{equation}",
    "\\begin{table}[t]",
    "  \\caption{Benchmark results.}",
    "  \\label{tab:res}",
    "  \\begin{tabular}{lc}",
    "    Ours & 51.2\\% \\\\",
    "  \\end{tabular}",
    "\\end{table}",
  ].join("\n");

  it("aligns PDF text selections back to exact LaTeX source spans across formatting & citations", () => {
    const hit = alignPdfSelectionToTex(sample, 2, "modular retrieval strategy");
    expect(hit.startLine).toBe(2);
    expect(hit.anchor.exact).toContain("modular retrieval");
    expect(hit.anchor.exact).toContain("strategy");

    const hit2 = alignPdfSelectionToTex(sample, 2, "cuts latency cleanly");
    expect(hit2.anchor.exact).toBe("cuts latency cleanly");
  });

  it("finds enclosing figure/table/equation environments for region box-annotations", () => {
    const eqEnv = findEnclosingTexEnv(sample, 4);
    expect(eqEnv).toMatchObject({ envName: "equation", startLine: 3, endLine: 6 });

    const tabEnv = findEnclosingTexEnv(sample, 11);
    expect(tabEnv).toMatchObject({ envName: "table", startLine: 7, endLine: 13 });

    expect(findEnclosingTexEnv(sample, 2)).toBeNull();
  });
});

describe("Pure-JS SyncTeX bidirectional mapping on a real multi-file build", () => {
  it("maps sections/method.tex lines -> PDF rects and back via inverseSyncPoint", async () => {
    const tc = await detectToolchains();
    if (!tc.latexmk || !tc.pdflatex) return;

    const workdir = await makeTempDir("ds-synctex-paper-");
    const cacheBase = await makeTempDir("ds-synctex-cache-");
    await mkdir(join(workdir, "sections"), { recursive: true });

    await writeFile(
      join(workdir, "sections", "method.tex"),
      [
        "\\section{Method}",
        "Our \\textbf{adaptive verification} framework aligns every citation and equation precisely.",
        "\\begin{equation}",
        "  y = W x + b",
        "\\end{equation}",
      ].join("\n"),
    );

    await writeFile(
      join(workdir, "main.tex"),
      [
        "\\documentclass[11pt]{article}",
        "\\usepackage{amsmath}",
        "\\begin{document}",
        "\\section{Introduction}",
        "Opening paragraph in the main root file.",
        "\\input{sections/method}",
        "\\end{document}",
      ].join("\n"),
    );

    const compiler = new TexCompiler({ cacheBaseDir: cacheBase });
    const compiled = await compiler.compile({ workdir, file: "sections/method.tex" });
    expect(compiled.ok).toBe(true);
    expect(compiled.synctexPath).toBeTruthy();

    const store = new SyncTexStore();
    const index = await store.load(compiled.synctexPath!, workdir, workdir);
    expect(index).not.toBeNull();
    expect(index!.pageCount).toBeGreaterThanOrEqual(1);

    // Forward sync: child file line 2 -> normalized PDF box on page 1
    const fwd = forwardSync(index!, { file: "sections/method.tex", startLine: 2, endLine: 2 });
    expect(fwd.length).toBeGreaterThan(0);
    expect(fwd[0]!.page).toBe(1);
    const rect = fwd[0]!.rects[0]!;
    expect(rect.x).toBeGreaterThan(0);
    expect(rect.y).toBeGreaterThan(0);
    expect(rect.w).toBeGreaterThan(0.05);

    // Inverse sync: clicking the center of that box maps straight back to `sections/method.tex` line 2!
    const inv = inverseSyncPoint(index!, 1, rect.x + rect.w / 2, rect.y + rect.h / 2);
    expect(inv).not.toBeNull();
    expect(inv!.file).toBe("sections/method.tex");
    expect(Math.abs(inv!.line - 2)).toBeLessThanOrEqual(1);

    // Full end-to-end alignment from PDF selection text back to child `.tex` anchor
    const childSrc = await readFile(join(workdir, "sections", "method.tex"), "utf8");
    const aligned = alignPdfSelectionToTex(childSrc, inv!.line, "adaptive verification framework");
    expect(aligned.anchor.exact).toContain("adaptive verification");
    expect(aligned.startLine).toBe(2);

    // P0-10 / P2-2: huge line span & invalid lines return safely without spinning
    const huge = forwardSync(index!, { file: "sections/method.tex", startLine: 1, endLine: 9_999_999 });
    expect(huge.length).toBeGreaterThan(0);
    expect(forwardSync(index!, { file: "sections/method.tex", startLine: -5, endLine: 10 })).toEqual([]);
    expect(forwardSync(index!, { file: "sections/method.tex", startLine: Number.NaN })).toEqual([]);
  }, 30_000);
});
