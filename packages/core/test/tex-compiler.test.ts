import { mkdtemp, readdir, rm, writeFile, mkdir, stat, symlink, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  TexCompiler,
  cacheDirForRoot,
  defaultTexCacheBaseDir,
  detectTexEngine,
  detectToolchains,
  discoverTexProject,
  extractTexIncludes,
  parseMagicProgram,
  parseMagicRoot,
  parseTexLog,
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

async function listAllFiles(dir: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const out: string[] = [];
  for (const e of entries) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...(await listAllFiles(join(dir, e.name), rel)));
    else out.push(rel);
  }
  return out.sort();
}

async function createMultiFileEnglishPaper(root: string): Promise<void> {
  await mkdir(join(root, "sections"), { recursive: true });
  await mkdir(join(root, "tables"), { recursive: true });

  await writeFile(
    join(root, "macros.tex"),
    `\\newcommand{\\method}{\\textsc{DocStudio}}
\\newcommand{\\best}[1]{\\textbf{#1}}
`,
  );

  await writeFile(
    join(root, "refs.bib"),
    `@inproceedings{vaswani2017attention,
  title={Attention Is All You Need},
  author={Vaswani, Ashish and Shazeer, Noam},
  booktitle={NeurIPS},
  year={2017}
}
`,
  );

  await writeFile(
    join(root, "sections", "intro.tex"),
    `% !TEX root = ../main.tex
\\section{Introduction}
Transformer architectures~\\cite{vaswani2017attention} remain the backbone of modern reasoning models.
In this work we present \\method{}, a local-first workbench for multi-file paper review.
`,
  );

  await writeFile(
    join(root, "sections", "method.tex"),
    `\\section{Method}
We formulate the review objective as minimizing layout drift across pages:
\\begin{equation}
  \\mathcal{L}(\\theta) = \\sum_{i=1}^{N} \\ell(f_\\theta(x_i), y_i).
  \\label{eq:obj}
\\end{equation}
As shown in Table~\\ref{tab:main}, our modular approach improves accuracy cleanly.
\\input{tables/results}
`,
  );

  await writeFile(
    join(root, "tables", "results.tex"),
    `\\begin{table}[t]
\\centering
\\caption{Main comparison on multi-file benchmarks.}
\\label{tab:main}
\\begin{tabular}{lcc}
\\hline
Method & Macro-F1 & Overhead \\\\
\\hline
Baseline & 35.1\\% & 0\\% \\\\
\\method{} & \\best{51.2\\%} & +10.9\\% \\\\
\\hline
\\end{tabular}
\\end{table}
`,
  );

  await writeFile(
    join(root, "main.tex"),
    `\\documentclass[11pt]{article}
\\usepackage{amsmath, amssymb}
\\input{macros}
\\title{Local-First Multi-File Paper Review}
\\author{Research Group}
\\date{}
\\begin{document}
\\maketitle
\\input{sections/intro}
\\input{sections/method}
\\bibliographystyle{plain}
\\bibliography{refs}
\\end{document}
`,
  );
}

describe("TeX project discovery & engine inference", () => {
  it("detects magic comments, includes, and English vs CJK engines", () => {
    expect(parseMagicRoot("% !TEX root = ../main.tex\n\\section{Intro}")).toBe("../main.tex");
    expect(parseMagicProgram("% !TEX program = xelatex\n\\documentclass{article}")).toBe("xelatex");
    expect(detectTexEngine("\\documentclass{article}\n\\usepackage{amsmath}")).toBe("pdflatex");
    expect(detectTexEngine("\\documentclass{ctexart}\n\\begin{document}")).toBe("xelatex");
    expect(detectTexEngine("\\documentclass{article}\n\\usepackage{xeCJK}")).toBe("xelatex");
    expect(detectTexEngine("\\documentclass{article}", ["\\usepackage[UTF8]{ctex}"])).toBe("xelatex");
    expect(extractTexIncludes("% \\input{ignored}\n\\input{macros}\n\\include{sections/intro}\n")).toEqual([
      "macros",
      "sections/intro",
    ]);
  });

  it("discovers rootFile and full dependency tree from any child section file", async () => {
    const dir = await makeTempDir("ds-tex-proj-");
    await createMultiFileEnglishPaper(dir);

    // From section with magic root
    const fromIntro = await discoverTexProject(dir, "sections/intro.tex");
    expect(fromIntro.rootFile).toBe("main.tex");
    expect(fromIntro.detectedEngine).toBe("pdflatex");
    expect(fromIntro.projectFiles).toEqual([
      "main.tex",
      "macros.tex",
      "sections/intro.tex",
      "sections/method.tex",
      "tables/results.tex",
    ]);

    // From section WITHOUT magic root (finds ancestor main.tex via \documentclass scan)
    const fromMethod = await discoverTexProject(dir, "sections/method.tex");
    expect(fromMethod.rootFile).toBe("main.tex");
    expect(fromMethod.projectFiles).toContain("tables/results.tex");
  });

  it("parses -file-line-error, classic TeX errors, and Tectonic diagnostics cleanly", () => {
    const workdir = "/tmp/paper";
    const log = [
      "./sections/method.tex:12: Undefined control sequence.",
      "l.12 \\badcmd",
      "LaTeX Warning: Reference `tab:missing' on page 1 undefined on input line 18.",
      "error: main.tex:4: failed to open file",
    ].join("\n");
    const parsed = parseTexLog(log, workdir, workdir);
    expect(parsed.errors).toHaveLength(2);
    expect(parsed.errors[0]).toMatchObject({ file: "sections/method.tex", line: 12 });
    expect(parsed.errors[1]).toMatchObject({ file: "main.tex", line: 4 });
    expect(parsed.warnings).toHaveLength(1);
    expect(parsed.warnings[0]?.line).toBe(18);
  });
});

describe("TexCompiler isolated build & last-good preservation", () => {
  it("compiles a multi-file paper with zero workspace pollution and preserves last-good PDF on error", async () => {
    const tc = await detectToolchains();
    if (!tc.latexmk || !tc.pdflatex) {
      // Skip live compilation assertion on CI runners without TeX installed
      return;
    }

    const workdir = await makeTempDir("ds-tex-paper-");
    const cacheBase = await makeTempDir("ds-tex-cache-");
    await createMultiFileEnglishPaper(workdir);
    const filesBefore = await listAllFiles(workdir);

    const compiler = new TexCompiler({ cacheBaseDir: cacheBase });
    const res1 = await compiler.compile({ workdir, file: "sections/method.tex" });
    expect(res1.ok).toBe(true);
    expect(res1.rootFile).toBe("main.tex");
    expect(res1.engine).toBe("pdflatex");
    expect(res1.toolchain).toBe("latexmk");
    expect(res1.pdfPath).toBeTruthy();
    expect(res1.synctexReady).toBe(true);
    expect(res1.errors).toHaveLength(0);
    expect((await stat(res1.pdfPath!)).size).toBeGreaterThan(1000);

    // Zero Git pollution: no .aux / .log / .bbl / .synctex.gz / .pdf created inside workdir!
    const filesAfter = await listAllFiles(workdir);
    expect(filesAfter).toEqual(filesBefore);

    // Break sections/method.tex with an undefined command → compile fails, error pinpoints file+line,
    // AND last-good.pdf stays intact!
    await writeFile(
      join(workdir, "sections", "method.tex"),
      `\\section{Method}
Broken command here: \\definitelyNotADefinedMacro{oops}
`,
    );
    const res2 = await compiler.compile({ workdir, file: "sections/method.tex" });
    expect(res2.ok).toBe(false);
    expect(res2.errors.length).toBeGreaterThan(0);
    expect(res2.errors.some((e) => e.file === "sections/method.tex" && e.line === 2)).toBe(true);
    expect(res2.pdfPath).toBe(res1.pdfPath);
    expect(res2.pdfVersion).toBe(res1.pdfVersion);
    expect((await stat(res2.pdfPath!)).size).toBeGreaterThan(1000);
  }, 30_000);

  it("blocks untrusted .latexmkrc via -norc, rejects option-like root filenames, and ignores symlinked sibling PDFs outside workdir", async () => {
    const workdir = await makeTempDir("ds-tex-sec-");
    const outsideDir = await makeTempDir("ds-tex-outside-");
    const cacheBase = await makeTempDir("ds-tex-cache-sec-");

    await writeFile(join(workdir, "-evil.tex"), "\\documentclass{article}\n\\begin{document}Hi\\end{document}\n");
    const compiler = new TexCompiler({ cacheBaseDir: cacheBase });

    // Option-like root filename must be rejected
    await expect(compiler.compile({ workdir, file: "-evil.tex", rootFile: "-evil.tex" })).rejects.toThrow(
      /unsafe root filename starting with '-'/,
    );

    // Symlinked sibling PDF escaping workdir must NOT be returned as a valid artifact
    await writeFile(join(outsideDir, "secret.pdf"), "%PDF-1.4\nsecret\n");
    await writeFile(join(workdir, "paper.tex"), "\\documentclass{article}\n\\begin{document}Hello\\end{document}\n");
    await symlink(join(outsideDir, "secret.pdf"), join(workdir, "paper.pdf"));
    const inspected = await compiler.inspectProject(workdir, "paper.tex");
    expect(inspected.hasCachedPdf).toBe(false);
    await rm(join(workdir, "paper.pdf"), { force: true });

    // Malicious .latexmkrc in project root must NOT execute (thanks to -norc)
    const tc = await detectToolchains();
    if (!tc.latexmk || !tc.pdflatex) return;
    const pwnMarker = join(outsideDir, "latexmkrc-executed.txt");
    await writeFile(
      join(workdir, ".latexmkrc"),
      `open(my $fh, '>', '${pwnMarker.replace(/'/g, "\\'")}'); print $fh "pwned"; close($fh); die "MUST NOT RUN";\n`,
    );
    const res = await compiler.compile({ workdir, file: "paper.tex" });
    expect(res.ok).toBe(true);
    await expect(access(pwnMarker)).rejects.toThrow();
  }, 30_000);

  it("uses persistent cache dir outside tmpdir, scopes cancel by buildId, and cleans aux on engine switch", async () => {
    const defaultBase = defaultTexCacheBaseDir();
    expect(defaultBase).toContain("dsh-doc-studio");
    if (process.platform === "darwin") {
      expect(defaultBase).not.toContain(tmpdir());
    }

    const workdir = await makeTempDir("ds-tex-cancel-");
    const cacheBase = await makeTempDir("ds-tex-cache-cancel-");
    await writeFile(join(workdir, "paper.tex"), "\\documentclass{article}\n\\begin{document}Hello\\end{document}\n");
    const compiler = new TexCompiler({ cacheBaseDir: cacheBase });
    const project = await discoverTexProject(workdir, "paper.tex");
    const absRoot = join(project.workdir, project.rootFile);

    // Cancelling with no active build & no buildId returns false
    expect(await compiler.cancel(absRoot)).toBe(false);
    // Pre-cancelling buildId "b-old" prevents that build from spawning without affecting "b-new"
    expect(await compiler.cancel(absRoot, "b-old")).toBe(true);
    const cancelledRes = await compiler.compile({ workdir, file: "paper.tex", buildId: "b-old" });
    expect(cancelledRes.ok).toBe(false);
    expect(cancelledRes.cancelled).toBe(true);

    // Seed a stale .aux and .last-engine from a different engine, then compile with pdflatex
    const tc = await detectToolchains();
    if (!tc.latexmk || !tc.pdflatex) return;
    const cacheDir = cacheDirForRoot(absRoot, cacheBase);
    await mkdir(cacheDir, { recursive: true });
    await writeFile(join(cacheDir, ".last-engine"), "xelatex\n");
    const staleAux = join(cacheDir, "stale-old-engine.aux");
    await writeFile(staleAux, "% stale xelatex aux\n");

    const okRes = await compiler.compile({ workdir, file: "paper.tex", engine: "pdflatex", buildId: "b-new" });
    expect(okRes.ok).toBe(true);
    expect(okRes.cancelled).toBeUndefined();
    await expect(access(staleAux)).rejects.toThrow();
  }, 30_000);
});
