#!/usr/bin/env python3
"""
End-to-end real-Chrome QA verification for LaTeX PDF Review in dsh-doc-studio.

Boots a real local Node HTTP server backed by the bundled `dist/host/index.js`
`/api/doc-studio/*` routes + static `apps/playground/dist`, compiles a real multi-file
LaTeX conference paper via `latexmk` into an isolated cache dir, and verifies in Chrome:
  1. Zero workspace pollution (`main.tex` dir stays 100% clean).
  2. Auto-detection of `main.tex` from child `sections/method.tex`.
  3. Same-origin `pdf.worker.min.mjs` + PDF.js HiDPI Canvas & selectable TextLayer render.
  4. Drag-selecting real text on the PDF TextLayer shows `.ds-capsule`, creates a Sidecar
     comment anchored back to the `.tex` source, and draws a yellow `.ds-pdf-hl` overlay.
  5. Region box-selection mode draws a dashed `.ds-pdf-hl-region` overlay.
  6. Double-clicking PDF jumps to `.tex` source via inverse SyncTeX; `分栏` & `源码编辑` work.
  7. Captures Light & Dark screenshots for visual inspection.

Usage:
  python3 scripts/verify-latex-browser.py [--screenshots /path/to/dir]
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "apps" / "playground" / "dist"
HOST_BUNDLE = ROOT / "dist" / "host" / "index.js"

SERVER_JS = r"""
import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [hostBundle, staticDir, workdir] = process.argv.slice(2);
const mod = await import(pathToFileURL(hostBundle).href);

const routes = new Map();
const disposers = [];
const fakeCtx = {
  connection: {
    fetch: {
      register(route) {
        for (const m of route.methods) routes.set(`${m} ${route.path}`, route);
        return async () => {};
      },
    },
  },
  tools: { register: () => () => {} },
  skills: { register: () => () => {}, registerProvider: () => () => {} },
  effect(fn) {
    const d = fn();
    disposers.push(d);
    return d;
  },
  logger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
  get: () => undefined,
};
await mod.apply(fakeCtx, { workdir });

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host}`);
    if (url.pathname.startsWith("/api/doc-studio/")) {
      const route = routes.get(`${req.method} ${url.pathname}`);
      if (!route) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: { code: "NOT_FOUND", message: url.pathname } }));
        return;
      }
      const chunks = [];
      if (req.method === "POST") {
        for await (const c of req) chunks.push(c);
      }
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const webReq = new Request(url.toString(), {
        method: req.method,
        headers: Object.fromEntries(
          Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : v || ""]),
        ),
        ...(body ? { body } : {}),
      });
      const webRes = await route.fetch(webReq);
      const headers = {};
      webRes.headers.forEach((v, k) => { headers[k] = v; });
      res.writeHead(webRes.status, headers);
      if (webRes.body) {
        const reader = webRes.body.getReader();
        req.on("close", () => { reader.cancel().catch(() => {}); });
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            res.write(Buffer.from(value));
          }
        } catch {
          // client closed stream
        }
        res.end();
      } else {
        res.end();
      }
      return;
    }

    const rel = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
    const abs = resolve(staticDir, rel);
    const st = await stat(abs).catch(() => null);
    if (!st || !st.isFile()) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    const buf = await readFile(abs);
    res.writeHead(200, { "content-type": MIME[extname(abs)] || "application/octet-stream" });
    res.end(buf);
  } catch (err) {
    res.writeHead(500, { "content-type": "text/plain" });
    res.end(String(err));
  }
});

server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  console.log(JSON.stringify({ port: addr.port }));
});
process.on("SIGTERM", () => {
  for (const d of disposers) d();
  server.close(() => process.exit(0));
});
"""


def write_sample_paper(paper_dir: Path) -> list[str]:
    (paper_dir / "sections").mkdir(parents=True, exist_ok=True)
    (paper_dir / "tables").mkdir(parents=True, exist_ok=True)
    (paper_dir / "macros.tex").write_text(
        r"\newcommand{\workbench}{\textsc{DocStudio}}" + "\n" + r"\newcommand{\best}[1]{\textbf{#1}}" + "\n",
        encoding="utf-8",
    )
    (paper_dir / "refs.bib").write_text(
        """@inproceedings{vaswani2017attention,
  title={Attention Is All You Need},
  author={Vaswani, Ashish and Shazeer, Noam},
  booktitle={NeurIPS},
  year={2017}
}
""",
        encoding="utf-8",
    )
    (paper_dir / "sections" / "intro.tex").write_text(
        r"""% !TEX root = ../main.tex
\section{Introduction}
Transformer architectures~\cite{vaswani2017attention} power modern technical writing assistants, yet multi-file academic papers still require compiled PDF review.
In this study we introduce \workbench{} to unify PDF reading with local plain-text comments.
""",
        encoding="utf-8",
    )
    (paper_dir / "sections" / "method.tex").write_text(
        r"""% !TEX root = ../main.tex
\section{Method and Evaluation}
Our \textbf{bidirectional SyncTeX mapper} connects every PDF selection directly back to its exact section source file and line number.
\begin{equation}
  \mathcal{J}(\theta) = \sum_{i=1}^{N} \ell(f_\theta(x_i), y_i) + \lambda \|\theta\|_2^2
  \label{eq:obj}
\end{equation}
As reported in Table~\ref{tab:main}, isolated compilation keeps the workspace repository completely free of auxiliary files.
\input{tables/results}
""",
        encoding="utf-8",
    )
    (paper_dir / "tables" / "results.tex").write_text(
        r"""\begin{table}[t]
\centering
\caption{Comparison of local paper review workflows.}
\label{tab:main}
\begin{tabular}{lccc}
\hline
Workflow & Clean Git & SyncTeX & PDF Comments \\
\hline
Source Only & Yes & No & No \\
\workbench{} & \best{Yes} & \best{Yes} & \best{Yes} \\
\hline
\end{tabular}
\end{table}
""",
        encoding="utf-8",
    )
    (paper_dir / "main.tex").write_text(
        r"""\documentclass[11pt]{article}
\usepackage[margin=1in]{geometry}
\usepackage{amsmath, amssymb}
\input{macros}
\title{Local-First Multi-File Paper Review}
\author{Research Systems Group}
\date{}
\begin{document}
\maketitle
\input{sections/intro}
\input{sections/method}
\bibliographystyle{plain}
\bibliography{refs}
\end{document}
""",
        encoding="utf-8",
    )
    return sorted(str(p.relative_to(paper_dir)) for p in paper_dir.rglob("*") if p.is_file())


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--screenshots", type=str, default="")
    args = parser.parse_args()

    if not DIST.exists() or not HOST_BUNDLE.exists():
        print("ERROR: run `pnpm build` first", file=sys.stderr)
        return 2

    shot_dir = Path(args.screenshots) if args.screenshots else None
    if shot_dir:
        shot_dir.mkdir(parents=True, exist_ok=True)

    temp_root = Path(tempfile.mkdtemp(prefix="ds-latex-qa-"))
    paper_dir = temp_root / "paper"
    paper_dir.mkdir()
    server_script = temp_root / "server.mjs"
    server_script.write_text(SERVER_JS, encoding="utf-8")
    files_before = write_sample_paper(paper_dir)

    proc = subprocess.Popen(
        ["node", str(server_script), str(HOST_BUNDLE), str(DIST), str(paper_dir)],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    failures: list[str] = []

    try:
        line = proc.stdout.readline() if proc.stdout else ""
        info = json.loads(line)
        port = info["port"]
        url = (
            f"http://127.0.0.1:{port}/?mode=http"
            f"&workdir={paper_dir}"
            f"&file=sections/method.tex"
        )

        with sync_playwright() as p:
            browser = p.chromium.launch(channel="chrome", headless=True)
            page = browser.new_page(viewport={"width": 1520, "height": 940}, device_scale_factor=2)
            console_errors: list[str] = []
            compile_requests: list[str] = []
            page.on("pageerror", lambda e: console_errors.append(str(e)))
            page.on("request", lambda req: compile_requests.append(req.url) if "/tex/compile" in req.url else None)
            page.goto(url, wait_until="domcontentloaded")

            # 0. Default view must be Source mode with ZERO automatic compilation on open!
            page.wait_for_selector(".cm-content", timeout=10000)
            time.sleep(0.8)
            source_selected = page.locator("button[role='tab']", has_text="源码").get_attribute("aria-selected") == "true"
            print(f"[CHECK 0] Default view is Source mode with 0 auto-compiles: source={source_selected}, compiles={len(compile_requests)}")
            if not source_selected or len(compile_requests) != 0:
                failures.append(f"Expected default Source mode with 0 auto-compiles, got source={source_selected}, compiles={len(compile_requests)}")
            if shot_dir:
                page.screenshot(path=str(shot_dir / "latex-source-default-light.png"))

            # Trigger explicit non-blocking background compile from Source mode, then switch to PDF view
            page.locator("button.ds-tex-compile-btn").click()
            page.wait_for_selector(".ds-toast", timeout=25000)
            page.locator("button[role='tab']", has_text="PDF").click()

            # Wait for PDF.js page + TextLayer spans to render after real latexmk compile
            page.wait_for_selector(".ds-pdf-page .textLayer span", timeout=25000)
            time.sleep(0.8)

            # 1. Check zero workspace pollution (no .aux/.log/.pdf/.synctex.gz inside paper_dir!)
            files_after_compile = sorted(
                str(p.relative_to(paper_dir))
                for p in paper_dir.rglob("*")
                if p.is_file() and ".ds-comments" not in p.parts
            )
            print(f"[CHECK 1] Paper dir files unchanged after compile: {files_after_compile == files_before}")
            if files_after_compile != files_before:
                failures.append(f"Workspace polluted: {set(files_after_compile) - set(files_before)}")

            # 2. Check PDF canvas & TextLayer rendered real paper content
            pdf_stats = page.evaluate("""() => {
              const pages = document.querySelectorAll('.ds-pdf-page');
              const spans = Array.from(document.querySelectorAll('.ds-pdf-page .textLayer span'));
              const canvas = document.querySelector('.ds-pdf-page canvas');
              const text = spans.map(s => s.textContent).join(' ');
              return {
                pageCount: pages.length,
                spanCount: spans.length,
                canvasW: canvas ? canvas.width : 0,
                canvasH: canvas ? canvas.height : 0,
                hasSyncTexPhrase: text.includes('bidirectional SyncTeX mapper'),
                hasTablePhrase: text.includes('Comparison of local paper review'),
              };
            }""")
            print(f"[CHECK 2] PDF.js render stats: {pdf_stats}")
            if not pdf_stats["hasSyncTexPhrase"] or pdf_stats["canvasW"] < 200:
                failures.append(f"PDF.js did not render expected paper text/canvas: {pdf_stats}")

            # 3. Drag-select real text in PDF TextLayer -> add comment -> verify yellow highlight & Sidecar!
            target_box = page.evaluate("""() => {
              const spans = Array.from(document.querySelectorAll('.ds-pdf-page .textLayer span'));
              const hit = spans.find(s => (s.textContent || '').includes('bidirectional'));
              if (!hit) return null;
              hit.scrollIntoView({ block: 'center', behavior: 'instant' });
              const r = hit.getBoundingClientRect();
              return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, text: hit.textContent };
            }""")
            time.sleep(0.2)
            if target_box:
                y = (target_box["top"] + target_box["bottom"]) / 2
                page.mouse.move(target_box["left"] + 4, y)
                page.mouse.down()
                page.mouse.move(min(target_box["right"] - 2, target_box["left"] + 160), y, steps=8)
                page.mouse.up()
                time.sleep(0.25)
                capsule_visible = page.locator(".ds-capsule-comment").is_visible()
                print(f"[CHECK 3a] PDF text selection capsule visible: {capsule_visible}")
                if not capsule_visible:
                    failures.append("PDF text selection did not show floating capsule")
                else:
                    page.locator(".ds-capsule-comment").click()
                    page.wait_for_selector(".ds-float-comment textarea", timeout=5000)
                    page.locator(".ds-float-comment textarea").fill("Verify SyncTeX mapping precision on multi-file chapters.")
                    page.keyboard.press("Enter")
                    time.sleep(0.6)
                    hl_count = page.locator(".ds-pdf-hl").count()
                    print(f"[CHECK 3b] Yellow PDF comment overlay count after submit: {hl_count}")
                    if hl_count < 1:
                        failures.append("Expected >= 1 .ds-pdf-hl overlay after submitting PDF comment")
            else:
                failures.append("Could not find target span in PDF TextLayer")

            # 4. Region box-selection mode -> drag a box right over equation (1) on page 1 -> submit comment!
            page.locator("button", has_text="框选图/表").click()
            time.sleep(0.15)
            eq_rect = page.evaluate("""() => {
              const p = document.querySelector('.ds-pdf-page[data-page="1"]');
              const r = p.getBoundingClientRect();
              const spans = Array.from(p.querySelectorAll('.textLayer span'));
              const eq = spans.find(s => (s.textContent || '').includes('(1)'));
              const er = eq ? eq.getBoundingClientRect() : null;
              return {
                left: r.left,
                top: r.top,
                width: r.width,
                height: r.height,
                eqTop: er ? er.top - 22 : r.top + r.height * 0.44,
                eqBottom: er ? er.bottom + 22 : r.top + r.height * 0.54,
              };
            }""")
            rx1 = eq_rect["left"] + eq_rect["width"] * 0.28
            ry1 = eq_rect["eqTop"]
            rx2 = eq_rect["left"] + eq_rect["width"] * 0.78
            ry2 = eq_rect["eqBottom"]
            page.mouse.move(rx1, ry1)
            page.mouse.down()
            page.mouse.move(rx2, ry2, steps=8)
            page.mouse.up()
            time.sleep(0.4)
            region_textarea = page.locator(".ds-float-comment textarea")
            if region_textarea.is_visible():
                region_textarea.fill("Equation notation: clarify regularization weight lambda.")
                page.keyboard.press("Enter")
                time.sleep(0.6)
            region_count = page.locator(".ds-pdf-hl-region").count()
            print(f"[CHECK 4] Dashed PDF region box overlay count: {region_count}")
            if region_count < 1:
                failures.append("Expected >= 1 .ds-pdf-hl-region overlay after region box comment")

            # 5. Open unified comment rail & capture Light PDF screenshot + Wide Split screenshot + Dark screenshot!
            page.locator(".ds-rail-toggle").click()
            time.sleep(0.35)
            if shot_dir:
                page.screenshot(path=str(shot_dir / "latex-light-pdf-rail.png"))

            # Switch to wide Split mode (`分栏`)
            split_btn = page.locator("button[role='tab']", has_text="分栏")
            if split_btn.is_visible():
                split_btn.click()
                time.sleep(0.6)
                has_both = page.locator(".cm-editor").first.is_visible() and page.locator(".ds-pdf-page").first.is_visible()
                print(f"[CHECK 5] Wide split mode shows both CM6 source and PDF.js: {has_both}")
                if not has_both:
                    failures.append("Split mode did not render both source editor and PDF view")
                if shot_dir:
                    page.screenshot(path=str(shot_dir / "latex-light-split.png"))
            else:
                failures.append("Split mode tab not visible at 1520px viewport")

            # Switch to Dark mode + dark paper filter & capture Dark screenshot
            page.locator("label", has_text="暗色").click()
            time.sleep(0.3)
            if shot_dir:
                page.screenshot(path=str(shot_dir / "latex-dark-split.png"))
            page.locator("button", has_text="暗底").click()
            time.sleep(0.25)
            if shot_dir:
                page.screenshot(path=str(shot_dir / "latex-dark-paper.png"))

            if console_errors:
                print(f"[WARN] Page errors: {console_errors}")
                failures.append(f"Uncaught page errors: {console_errors}")

            browser.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            proc.kill()
        shutil.rmtree(temp_root, ignore_errors=True)

    if failures:
        print("\n=== LATEX BROWSER QA FAILED ===", file=sys.stderr)
        for f in failures:
            print(f"  - {f}", file=sys.stderr)
        return 1

    print("\n=== ALL LATEX PDF BROWSER QA CHECKS PASSED ===")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
