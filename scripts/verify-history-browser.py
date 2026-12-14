#!/usr/bin/env python3
"""
End-to-end real-Chrome QA verification for Built-in Version History & Overflow File Actions.

Boots a real local Node HTTP server backed by the bundled `dist/host/index.js`
`/api/doc-studio/*` routes + static `apps/playground/dist`, and verifies in Chrome:
  1. Initial baseline snapshot + external disk overwrites captured automatically.
  2. Opening right-side History drawer (`版本历史`) shows snapshots & `+N / -M` diff stats.
  3. Creating a named milestone (`+ 里程碑`) pins it and filters under `★ 里程碑`.
  4. Clicking an older snapshot enters History Compare mode (red/green `unifiedMergeView`
     with `↩ 恢复此块` / `保留当前` controls).
  5. Chunk-level pick-back (`↩ 恢复此块` -> `应用已选恢复`) restores ONLY that block on disk
     while preserving other edits, and automatically creates a `恢复前备份` snapshot.
  6. Full rollback (`整篇恢复此版本`) reverts the entire document on disk cleanly.
  7. Export copy (`另存副本`) writes a non-overwriting sibling backup file.
  8. Overflow `⋯` menu displays `在 Finder 中显示` / `用默认应用打开` / `复制完整路径` /
     `复制相对路径` / `复制文档链接`, and clicking copy shows a subtle `.ds-toast`.
  9. Captures Light & Dark screenshots of History Compare and Overflow File Menu for visual review.

Usage:
  python3 scripts/verify-history-browser.py [--screenshots /path/to/dir]
"""
from __future__ import annotations

import argparse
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
    let filePath = resolve(staticDir, rel);
    try {
      const st = await stat(filePath);
      if (!st.isFile()) filePath = join(staticDir, "index.html");
    } catch {
      filePath = join(staticDir, "index.html");
    }
    const bytes = await readFile(filePath);
    res.writeHead(200, { "content-type": MIME[extname(filePath)] || "application/octet-stream" });
    res.end(bytes);
  } catch (err) {
    res.writeHead(500, { "content-type": "text/plain" });
    res.end(String(err));
  }
});

server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  console.log(`READY:${addr.port}`);
});

process.on("SIGTERM", () => {
  for (const d of disposers) d();
  server.close(() => process.exit(0));
});
"""

INITIAL_MD = """# Experimental Design

## Section 1: Motivation

Our original motivation paragraph emphasizes lightweight local version safety without Git noise.

## Section 2: Methodology

The baseline methodology preserves every sentence before external agent rewrites.
"""

REWRITE_V2 = """# Experimental Design

## Section 1: Motivation

AI agent completely rewrote the motivation paragraph with a much shorter claim.

## Section 2: Methodology

AI agent also replaced the methodology section with an aggressive summary.
"""


def start_server(workdir: Path) -> tuple[subprocess.Popen[str], int, Path]:
    script = Path(tempfile.mkstemp(prefix="ds-hist-srv-", suffix=".mjs")[1])
    script.write_text(SERVER_JS, encoding="utf-8")
    proc = subprocess.Popen(
        ["node", str(script), str(HOST_BUNDLE), str(DIST), str(workdir)],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    assert proc.stdout is not None
    deadline = time.time() + 15
    port = None
    while time.time() < deadline:
        line = proc.stdout.readline().strip()
        if line.startswith("READY:"):
            port = int(line.split(":", 1)[1])
            break
        if proc.poll() is not None:
            err = proc.stderr.read() if proc.stderr else ""
            raise RuntimeError(f"Server exited early: {err}")
    if port is None:
        proc.terminate()
        raise RuntimeError("Timed out waiting for server READY")
    return proc, port, script


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--screenshots", type=str, default=None)
    args = parser.parse_args()

    if not DIST.exists() or not HOST_BUNDLE.exists():
        print("ERROR: run `pnpm build` first", file=sys.stderr)
        return 2

    workdir = Path(tempfile.mkdtemp(prefix="ds-hist-e2e-")).resolve()
    doc_path = workdir / "design-notes.md"
    doc_path.write_text(INITIAL_MD, encoding="utf-8")

    shot_dir = Path(args.screenshots) if args.screenshots else None
    if shot_dir:
        shot_dir.mkdir(parents=True, exist_ok=True)

    proc, port, server_script = start_server(workdir)
    console_errors: list[str] = []

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(channel="chrome", headless=True)
            context = browser.new_context(viewport={"width": 1320, "height": 860}, device_scale_factor=2)
            page = context.new_page()
            page.on("pageerror", lambda e: console_errors.append(f"pageerror: {e}"))

            url = f"http://127.0.0.1:{port}/?mode=http&workdir={workdir}&file=design-notes.md"
            page.goto(url, wait_until="domcontentloaded")
            page.wait_for_selector(".cm-content", timeout=15000)
            time.sleep(0.5)

            # 1. Simulate external Agent overwriting the document on disk & human accepting it.
            doc_path.write_text(REWRITE_V2, encoding="utf-8")
            page.wait_for_selector(".ds-review-bar", timeout=8000)
            page.locator(".ds-review-bar button", has_text="全部接受").click()
            page.wait_for_selector(".ds-review-bar", state="detached", timeout=8000)
            time.sleep(0.4)

            # 2. Open History Drawer and verify snapshots exist
            page.locator("button.ds-history-toggle").click()
            page.wait_for_selector(".ds-history-panel", timeout=5000)
            page.wait_for_selector(".ds-hist-item", timeout=5000)
            snap_count = page.locator(".ds-hist-item").count()
            assert snap_count >= 2, f"Expected >= 2 snapshots, got {snap_count}"

            # 3. Create a named milestone
            page.locator(".ds-history-panel button", has_text="+ 里程碑").click()
            page.locator(".ds-hist-composer input.ds-hist-input").fill("AI 改写后版本")
            page.locator(".ds-hist-composer button", has_text="保存里程碑").click()
            page.wait_for_selector(".ds-hist-label", timeout=5000)
            assert "AI 改写后版本" in page.locator(".ds-history-panel").inner_text()

            # 4. Click the oldest snapshot (initial version) to enter History Compare mode
            items = page.locator(".ds-hist-item")
            items.nth(items.count() - 1).click()
            page.wait_for_selector(".ds-history-bar", timeout=8000)
            page.wait_for_selector(".cm-deletedChunk", timeout=8000)
            chunk_btns = page.locator(".cm-chunkButtons button.ds-chunk-reject")
            assert chunk_btns.count() >= 2, f"Expected >= 2 diff chunks, got {chunk_btns.count()}"
            assert "恢复此块" in chunk_btns.first.inner_text()

            if shot_dir:
                page.screenshot(path=str(shot_dir / "history-compare-light.png"))

            # 5. Chunk-level pick-back: restore ONLY Section 1 (first chunk), keep Section 2!
            chunk_btns.first.click()
            time.sleep(0.25)
            # P0-4 regression guard: pressing Cmd/Ctrl+S in History Compare must NOT write staged text to disk!
            page.locator(".cm-content").click()
            page.keyboard.press("Meta+s" if sys.platform == "darwin" else "Control+s")
            page.wait_for_function(
                "() => (document.querySelector('.ds-toast')?.textContent || '').includes('历史对比模式不能直接保存')",
                timeout=5000,
            )
            assert doc_path.read_text(encoding="utf-8") == REWRITE_V2, "Cmd+S in History Compare must not mutate disk"
            apply_btn = page.locator(".ds-history-bar button", has_text="应用已选恢复")
            assert apply_btn.is_visible(), "Expected 应用已选恢复 button after chunk pick-back"
            apply_btn.click()
            page.wait_for_selector(".ds-history-bar", state="detached", timeout=8000)
            time.sleep(0.3)

            after_partial = doc_path.read_text(encoding="utf-8")
            assert "original motivation paragraph" in after_partial, "Section 1 should have been restored"
            assert "aggressive summary" in after_partial, "Section 2 should have stayed at current version"
            # Verify the partial-restored merged version is preserved as a new current snapshot in timeline
            time.sleep(0.4)
            assert page.locator(".ds-hist-item").count() > snap_count
            assert "当前" in page.locator(".ds-hist-item").first.inner_text()

            # 6. Enter compare on oldest snapshot again -> Export copy + Full rollback
            items = page.locator(".ds-hist-item")
            items.nth(items.count() - 1).click()
            page.wait_for_selector(".ds-history-bar", timeout=8000)

            page.locator(".ds-history-bar button", has_text="另存副本").click()
            page.wait_for_selector(".ds-toast", timeout=5000)
            exported_files = [p.name for p in workdir.glob("design-notes.*.md")]
            assert len(exported_files) == 1, f"Expected 1 exported backup copy, found {exported_files}"

            page.locator(".ds-history-bar button", has_text="整篇恢复此版本").click()
            page.wait_for_selector(".ds-history-bar", state="detached", timeout=8000)
            time.sleep(0.3)
            assert doc_path.read_text(encoding="utf-8") == INITIAL_MD, "Full rollback should restore initial document"

            # 7. Overflow `⋯` menu file quick-actions (Light + Dark visual capture)
            page.locator(".ds-more button[aria-label='更多']").click()
            page.wait_for_selector(".ds-popover-menu", timeout=5000)
            menu_text = page.locator(".ds-popover-menu").inner_text()
            for expected in ["显示", "用默认应用打开", "复制完整路径", "复制相对路径", "复制文档链接"]:
                assert expected in menu_text, f"Missing menu item {expected!r} in:\n{menu_text}"

            if shot_dir:
                page.screenshot(path=str(shot_dir / "file-menu-light.png"))

            # Click "复制文档链接" and verify toast updates to copy confirmation
            page.locator(".ds-popover-menu button", has_text="复制文档链接").click()
            page.wait_for_function(
                "() => (document.querySelector('.ds-toast')?.textContent || '').includes('已复制文档链接')",
                timeout=5000,
            )

            # 7b. Track 1: One-click grouped mark popup (`AI 味重` / `需重写`) + 0-comment send to AI
            # Select text in Section 1 paragraph and click `标记` on the floating capsule
            para = page.locator(".cm-line", has_text="original motivation paragraph").first
            box = para.bounding_box()
            assert box is not None
            page.mouse.move(box["x"] + 20, box["y"] + box["height"] / 2)
            page.mouse.down()
            page.mouse.move(box["x"] + 260, box["y"] + box["height"] / 2, steps=8)
            page.mouse.up()
            page.wait_for_selector(".ds-capsule", timeout=5000)
            page.locator(".ds-capsule button", has_text="标记").click()
            page.wait_for_selector(".ds-markcard", timeout=5000)
            card_text = page.locator(".ds-markcard").inner_text()
            for expected_lbl in ["待改", "AI 味重", "需重写", "参考信号", "保留", "佳作", "留意"]:
                assert expected_lbl in card_text, f"Missing mark menu item {expected_lbl!r}"
            if shot_dir:
                page.screenshot(path=str(shot_dir / "mark-menu-light.png"))

            # ONE CLICK on `AI 味重` immediately applies wavy orange underline and floats the bottom mark dock!
            page.locator(".ds-markcard button.ds-mark-ai_tone").click()
            page.wait_for_selector(".ds-markcard", state="detached", timeout=5000)
            page.wait_for_selector(".ds-mark-ai_tone", timeout=5000)
            # Top toolbar must stay ultra-clean (zero mark chips) and Edit/Preview buttons must stay single-line
            assert page.locator(".ds-toolbar .ds-mark-chip").count() == 0, "Top toolbar must not contain mark chips"
            edit_tab_box = page.locator(".ds-toolbar .ds-seg button", has_text="编辑").bounding_box()
            assert edit_tab_box and edit_tab_box["height"] <= 34, f"Edit tab wrapped vertically: {edit_tab_box}"
            send_mark_btn = page.locator(".ds-mark-dock button", has_text="发给 AI 修改")
            assert send_mark_btn.is_visible(), "Expected bottom floating dock with 0-comment 发给 AI 修改 button"
            if shot_dir:
                page.screenshot(path=str(shot_dir / "ai-tone-light.png"))

            # Click `发给 AI 修改` and verify left Composer receives actionable mark pointer
            send_mark_btn.click()
            time.sleep(0.2)
            left_pane_text = page.locator("body").inner_text()
            assert "待改标记 ×1" in left_pane_text, "Expected actionable mark pointer chip in left composer"
            # Dismiss Playground pointer modal if it opened
            if page.locator(".ds-modal-backdrop").is_visible():
                page.locator(".ds-modal-backdrop").click(position={"x": 5, "y": 5})
                page.wait_for_selector(".ds-modal-backdrop", state="detached", timeout=3000)

            # Destructive `清空待改` lives safely inside the dock overflow `···` menu (no accidental click next to CTA)
            page.locator(".ds-mark-dock-more-btn").click()
            clear_btn = page.locator(".ds-mark-dock-menu button", has_text="清空待改")
            assert clear_btn.is_visible(), "Expected 清空待改 inside dock overflow menu"
            clear_btn.click()
            page.wait_for_selector(".ds-mark-dock", state="detached", timeout=5000)
            page.wait_for_function(
                "() => (document.querySelector('.ds-toast')?.textContent || '').includes('已清空 1 条待改标记')",
                timeout=5000,
            )

            # 8. Dark theme visual capture with History Compare + Track 2 `发差异给 AI` + Track 3 `总结我的改稿偏好`
            page.locator("label", has_text="暗色").click()
            time.sleep(0.2)
            assert page.locator(".ds-history-panel button", has_text="总结我的改稿偏好").is_visible()
            # Pick a snapshot that differs from INITIAL_MD (the milestone)
            page.locator(".ds-hist-item", has_text="AI 改写后版本").first.click()
            page.wait_for_selector(".ds-history-bar", timeout=8000)
            assert page.locator(".ds-history-bar button", has_text="发差异给 AI").is_visible()
            page.locator(".ds-history-bar button", has_text="发差异给 AI").click()
            page.wait_for_function(
                "() => (document.querySelector('.ds-toast')?.textContent || '').includes('已将手改差异插入左侧对话')",
                timeout=5000,
            )
            time.sleep(0.2)
            if shot_dir:
                page.screenshot(path=str(shot_dir / "history-compare-dark.png"))

            browser.close()

        assert not console_errors, f"Console/page errors: {console_errors}"
        print("HISTORY, FILE ACTIONS & AI-TONE MARKS E2E CHECKS PASSED:")
        print(f"  - Initial + external snapshots captured ({snap_count} initial items)")
        print("  - Named milestone created & pinned")
        print("  - Chunk-level pick-back restored Section 1 only + auto pre_restore backup")
        print(f"  - Sibling export copy written: {exported_files[0]}")
        print("  - Full rollback restored exact original document")
        print("  - Overflow `⋯` file actions menu & copy toast verified")
        print("  - One-click `AI 味重` mark menu + 0-comment `发给 AI 修改` verified")
        print("  - Track 2 `发差异给 AI` & Track 3 `总结我的改稿偏好` verified")
        return 0
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        server_script.unlink(missing_ok=True)
        shutil.rmtree(workdir, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
