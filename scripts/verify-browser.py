#!/usr/bin/env python3
"""
Automated real-Chrome QA verification for dsh-doc-studio (apps/playground/dist).

Verifies:
  1. Zero vertical margin on all direct children of `.cm-content` (prevents CM6 heightMap drift).
  2. Exact L->R and R->L mouse drag selection on H1-H6 headings before & after display math,
     GFM tables, and Mermaid diagrams (must select the heading itself, never the line below).
  3. Exact L->R mouse drag selection on list items below block widgets.
  4. Zero negative text-indent / zero horizontal overlap on inline KaTeX (`.ds-math-inline`)
     inside `.cm-line.ds-cm-li` list items.
  5. Monotonic hanging-indent progression across nested list depths (d0 < d1 < d2) and clean
     wrapped-line alignment.
  6. Captures light & dark theme screenshots for visual inspection.

Usage:
  python3 scripts/verify-browser.py [--screenshots /path/to/dir]
"""
from __future__ import annotations

import argparse
import http.server
import json
import os
import socketserver
import sys
import threading
import time
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "apps" / "playground" / "dist"

QA_DOC = r"""# Doc Studio Live Preview QA Document

> Blockquote verification: left vertical bar, upright CJK typography, and zero impact on CM6 height measurement.

## 1. 一级/二级标题与块级公式

给定查询 $q$ 与语料库 $\mathcal{D}$，检索生成系统的联合打分可表示为：

$$
\mathrm{Score}(y \mid q) = \sum_{i=1}^{k} \pi(z_i \mid q)\, p_\theta(y \mid q, z_i) - \lambda \cdot \Delta_{\text{lat}}(z_i)
$$

其中 $\Delta_{\text{acc}}$ 衡量准确度提升，$\Delta_{\text{lat}}$ 衡量延迟开销。

## 2. GFM 表格与三级标题

| 方案 | 机制 | Macro-F1 | 额外开销 | 备注 |
| :--- | :--- | :---: | :---: | :--- |
| Baseline | 基础检索 | 35.1% | 0% | 仅基座模型 |
| Reranker | 重排过滤 | **51.2%** | +10.9% | 精度与速度兼顾 |

### 2.1 三级标题：多层嵌套列表与行内公式

1. **核心评估体系**：
  - 召回阶段考核 $\Delta_{\text{acc}}$，推理阶段考核 $\Delta_{\text{lat}}$。
    - 四档分级语义：
      - `0` 档（基础条件未满足）：输入阶段即违背对应规则的前置条件 $g_{\text{pre}}$；
      - `1` 档（前置合理但结果未达标）：满足 $g_{\text{pre}}$，但验证集未达到基础阈值 $g_{\text{post}}$ 或未超过基线；
      - `2` 档（达标且一般提升）：同时满足 $g_{\text{pre}}$ 与 $g_{\text{post}}$，但未同时达到强提升双阈值；
      - `3` 档（达标且显著提升）：同时满足 $g_{\text{pre}}$ 与 $g_{\text{post}}$，且相对基线提升 $\ge 30\%$ 并且校正增益 $\ge 20\%$。
    - *直观示例*：若某检索方案启用重排后自身指标增长 `42%`、对照组增长 `12%`，则扣除基线波动的超额涨幅为 $1.42/1.12 - 1 = +26.8\%$（同时满足 $\ge 30\%$ 与 $\ge 20\%$），归入 `3` 档；若对照组增长 `25%`，超额涨幅为 `+13.6%`，则归入 `2` 档，避免把整体波动误判为显著提升。
2. **辅助任务（无空行紧接子列表的有序项）**：检验 CommonMark `2.` 编号渲染与对齐。
  - [x] 已完成：多级圆点与悬挂缩进
  - [ ] 待复核：行内公式与长文本换行对齐

---

## 3. Mermaid 图表

```mermaid
flowchart LR
  A[用户查询] --> B[查询改写]
  B --> C[索引召回]
  C --> D[交叉重排]
```

#### 3.1 四级标题：模块化检索与自适应重排架构 (Modular Retrieval & Adaptive Reranking)

- **核心问题**：全量上下文拼接会加重长文本推理负担并引入噪声干扰，过于严苛的过滤规则又会导致漏召回；同时将所有打分逻辑塞入单个单体模块容易输出冗余信号，限制下游模型的判断力。
- **方法设计**：将长期索引存储与单次推理上下文解耦，并在上下游两端保持充分自适应能力：
  - **模块化片段表示与轻量重排器**：将候选集合表示为模块化集合 $\mathcal{L} = \{e_i = (\tau_i, \kappa_i, h_i)\}_{i=1}^{m}$，不预设固定条数、长度上限或强制模板。

##### 3.1.1 五级标题：边界回归检查

###### 3.1.1.1 六级标题：最深层级标题可精准框选

- 结束行：用于确保上方全部标题均处于非光标行（完整 Live Preview 渲染态）。
"""


def start_server(dist_dir: Path):
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(dist_dir), **kwargs)

        def log_message(self, *args):
            pass

    httpd = socketserver.TCPServer(("127.0.0.1", 0), Handler)
    port = httpd.server_address[1]
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    return httpd, port


def replace_editor_doc(page, text: str):
    """Replace the CM6 document cleanly via select-all + insertText (no internal hook needed)."""
    page.locator(".cm-content").click()
    page.keyboard.press("Meta+a" if sys.platform == "darwin" else "Control+a")
    page.keyboard.press("Backspace")
    # Insert via paste event or insert_text (fast and fires normal CM6 update)
    page.keyboard.insert_text(text)
    # Move caret to very end so every heading/math/table/mermaid above renders live-preview
    page.keyboard.press("Meta+ArrowDown" if sys.platform == "darwin" else "Control+End")
    time.sleep(0.8)


def scroll_line_into_view(page, selector_or_index: int):
    return page.evaluate(
        """(idx) => {
          const lines = document.querySelectorAll('.cm-line');
          const el = lines[idx];
          if (!el) return null;
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          return true;
        }""",
        selector_or_index,
    )


def drag_and_read(page, x1: float, y1: float, x2: float, y2: float) -> str:
    page.mouse.move(x1, y1)
    page.mouse.down()
    page.mouse.move(x2, y2, steps=10)
    page.mouse.up()
    time.sleep(0.05)
    return page.evaluate("() => (window.getSelection()?.toString() || '').trim()")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--screenshots", type=str, default="", help="Optional directory to save light/dark screenshots")
    args = parser.parse_args()

    if not DIST.exists():
        print(f"ERROR: {DIST} does not exist. Run `pnpm build` first.", file=sys.stderr)
        return 2

    shot_dir = Path(args.screenshots) if args.screenshots else None
    if shot_dir:
        shot_dir.mkdir(parents=True, exist_ok=True)

    httpd, port = start_server(DIST)
    failures: list[str] = []

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(channel="chrome", headless=True)
            page = browser.new_page(viewport={"width": 1280, "height": 900}, device_scale_factor=2)
            page.goto(f"http://127.0.0.1:{port}/", wait_until="networkidle")
            page.wait_for_selector(".cm-line", timeout=10000)
            time.sleep(0.4)

            replace_editor_doc(page, QA_DOC)
            # Wait for mermaid SVG async render + requestMeasure
            time.sleep(1.0)

            # 1. Check NO direct child of .cm-content has non-zero vertical margin
            bad_margins = page.evaluate("""() => {
              const content = document.querySelector('.cm-content');
              return Array.from(content.children).map(el => {
                const cs = getComputedStyle(el);
                return { tag: el.tagName, cls: el.className, mt: cs.marginTop, mb: cs.marginBottom };
              }).filter(x => x.mt !== '0px' || x.mb !== '0px');
            }""")
            print(f"[CHECK 1] Non-zero vertical margins on .cm-content children: {bad_margins}")
            if bad_margins:
                failures.append(f"Non-zero vertical margins on .cm-content children: {bad_margins}")

            # 2. Test L->R and R->L drag selection on EVERY heading (H1..H6) across the entire doc
            heading_targets = [
                ("ds-cm-h1", "Doc Studio"),
                ("ds-cm-h2", "1. 一级/二级标题"),
                ("ds-cm-h2", "2. GFM 表格"),
                ("ds-cm-h3", "2.1 三级标题"),
                ("ds-cm-h2", "3. Mermaid 图表"),
                ("ds-cm-h4", "3.1 四级标题"),
                ("ds-cm-h5", "3.1.1 五级标题"),
                ("ds-cm-h6", "3.1.1.1 六级标题"),
            ]
            print("\n[CHECK 2] Heading L->R and R->L drag selection accuracy:")
            for cls_want, substr in heading_targets:
                # Scroll the heading into view cleanly by text match
                box = page.evaluate(
                    """([clsWant, substr]) => {
                      const scroller = document.querySelector('.cm-scroller');
                      // Scan through scroll positions if virtualized
                      const findEl = () => Array.from(document.querySelectorAll('.cm-line')).find(
                        el => el.className.includes(clsWant) && el.innerText.includes(substr)
                      );
                      let el = findEl();
                      if (!el) {
                        for (let y = 0; y <= scroller.scrollHeight; y += 300) {
                          scroller.scrollTop = y;
                          el = findEl();
                          if (el) break;
                        }
                      }
                      if (!el) return null;
                      el.scrollIntoView({ block: 'center', behavior: 'instant' });
                      return true;
                    }""",
                    [cls_want, substr],
                )
                time.sleep(0.25)
                rect = page.evaluate(
                    """([clsWant, substr]) => {
                      const el = Array.from(document.querySelectorAll('.cm-line')).find(
                        el => el.className.includes(clsWant) && el.innerText.includes(substr)
                      );
                      if (!el) return null;
                      const r = el.getBoundingClientRect();
                      const span = el.querySelector('.ds-md-heading') || el;
                      const sr = span.getBoundingClientRect();
                      return {
                        text: el.innerText.trim(),
                        left: r.left,
                        right: r.right,
                        top: r.top,
                        bottom: r.bottom,
                        textTop: sr.top,
                        textBottom: sr.bottom,
                        textLeft: sr.left,
                      };
                    }""",
                    [cls_want, substr],
                )
                if not box or not rect:
                    msg = f"Heading not found: {cls_want} ({substr})"
                    print(f"  [FAIL] {msg}")
                    failures.append(msg)
                    continue

                y = (rect["textTop"] + rect["textBottom"]) / 2
                sel_lr = drag_and_read(page, rect["textLeft"] + 2, y, rect["textLeft"] + 165, y)
                sel_rl = drag_and_read(page, rect["textLeft"] + 165, y, rect["textLeft"] + 2, y)
                ok_lr = bool(sel_lr) and sel_lr in rect["text"]
                ok_rl = bool(sel_rl) and sel_rl in rect["text"]
                status = "OK" if (ok_lr and ok_rl) else "FAIL"
                print(f"  [{status}] {cls_want} {substr!r}: L->R={sel_lr!r} | R->L={sel_rl!r}")
                if not ok_lr:
                    failures.append(f"{cls_want} {substr!r} L->R drag selected {sel_lr!r} instead of substring of {rect['text']!r}")
                if not ok_rl:
                    failures.append(f"{cls_want} {substr!r} R->L drag selected {sel_rl!r} instead of substring of {rect['text']!r}")

            # 3. Check list item drag selection right below H4
            h4_li_rect = page.evaluate("""() => {
              const el = Array.from(document.querySelectorAll('.cm-line.ds-cm-li')).find(e => e.innerText.includes('核心问题'));
              if (!el) return null;
              el.scrollIntoView({ block: 'center', behavior: 'instant' });
              const r = el.getBoundingClientRect();
              const strong = el.querySelector('.ds-md-strong');
              const sr = strong ? strong.getBoundingClientRect() : r;
              return { text: el.innerText.trim(), left: sr.left, top: sr.top, bottom: sr.bottom };
            }""")
            time.sleep(0.2)
            if h4_li_rect:
                y = (h4_li_rect["top"] + h4_li_rect["bottom"]) / 2
                sel_li = drag_and_read(page, h4_li_rect["left"] + 2, y, h4_li_rect["left"] + 160, y)
                # Strip markdown emphasis delimiters that unfold once the caret lands on `**核心问题**`
                normalized_sel = sel_li.replace("**", "")
                ok_li = bool(normalized_sel) and normalized_sel in h4_li_rect["text"]
                print(f"\n[CHECK 3] List item below H4 L->R drag: [{'OK' if ok_li else 'FAIL'}] selected={sel_li!r}")
                if not ok_li:
                    failures.append(f"List item below H4 L->R drag selected {sel_li!r}")
            else:
                failures.append("List item below H4 not found")

            # 3b. Check inline KaTeX formula BELOW the Mermaid block actually rendered (not stuck as raw `$...$`)
            after_mermaid_math = page.evaluate("""() => {
              const el = Array.from(document.querySelectorAll('.cm-line.ds-cm-li')).find(e => e.innerText.includes('模块化片段表示'));
              if (!el) return { found: false };
              const mathEl = el.querySelector('.ds-math-inline');
              return {
                found: true,
                hasMathWidget: !!mathEl,
                tex: mathEl ? mathEl.dataset.tex : null,
                rawSnippet: el.innerText.slice(0, 80),
              };
            }""")
            print(f"\n[CHECK 3b] Inline math after Mermaid block: {after_mermaid_math}")
            if not after_mermaid_math.get("hasMathWidget"):
                failures.append(f"Inline math after Mermaid block failed to render as KaTeX: {after_mermaid_math}")

            # 4. Check inline KaTeX inside nested lists (zero text-indent, zero overlap with preceding text!)
            page.evaluate("""() => {
              const el = Array.from(document.querySelectorAll('.cm-line.ds-cm-li')).find(e => e.innerText.includes('四档分级语义'));
              if (el) el.scrollIntoView({ block: 'start', behavior: 'instant' });
            }""")
            time.sleep(0.3)
            # Clear selection / move caret to end so list items are fully rendered
            page.mouse.click(50, 50)
            time.sleep(0.2)

            math_results = page.evaluate("""() => {
              const items = Array.from(document.querySelectorAll('.cm-line.ds-cm-li .ds-math-inline'));
              return items.map(el => {
                const cs = getComputedStyle(el);
                const r = el.getBoundingClientRect();
                const kh = el.querySelector('.katex-html');
                const kr = kh ? kh.getBoundingClientRect() : null;
                // Also check preceding sibling text node right edge (if same line)
                let prevOverlap = 0;
                const prev = el.previousSibling?.previousSibling; // skip cm-widgetBuffer
                if (prev && prev.nodeType === Node.TEXT_NODE && prev.textContent.trim().length > 0) {
                  const range = document.createRange();
                  range.setStart(prev, Math.max(0, prev.textContent.length - 1));
                  range.setEnd(prev, prev.textContent.length);
                  const pr = range.getBoundingClientRect();
                  if (Math.abs(pr.top - r.top) < 12 && kr && kr.left < pr.right - 2) {
                    prevOverlap = Math.round(pr.right - kr.left);
                  }
                }
                return {
                  tex: el.dataset.tex,
                  textIndent: cs.textIndent,
                  delta: kr ? Math.round(kr.left - r.left) : null,
                  prevOverlap,
                };
              });
            }""")
            print(f"\n[CHECK 4] Inline math inside .cm-line.ds-cm-li ({len(math_results)} formulas checked):")
            if len(math_results) < 5:
                failures.append(f"Expected >= 5 inline math formulas inside list items, found {len(math_results)}")
            for m in math_results:
                bad = m["textIndent"] != "0px" or (m["delta"] is not None and m["delta"] < -1) or m["prevOverlap"] > 0
                print(f"  [{'FAIL' if bad else 'OK'}] {m}")
                if bad:
                    failures.append(f"Inline math overlap/indent bug: {m}")

            # 5. Check nested list indentation progression (depth 0 < depth 1 < depth 2 < depth 3)
            indent_check = page.evaluate("""() => {
              const wanted = ['核心评估体系', '召回阶段考核', '四档分级语义', '基础条件未满足'];
              return wanted.map(key => {
                const el = Array.from(document.querySelectorAll('.cm-line.ds-cm-li')).find(e => e.innerText.includes(key));
                if (!el) return { key, found: false };
                const cs = getComputedStyle(el);
                return {
                  key,
                  found: true,
                  depth: el.style.getPropertyValue('--ds-li-depth').trim(),
                  paddingLeft: parseFloat(cs.paddingLeft),
                  textIndent: parseFloat(cs.textIndent),
                };
              });
            }""")
            print("\n[CHECK 5] Nested list hanging-indent progression:")
            for ic in indent_check:
                print(f"  {ic}")
            if all(ic.get("found") for ic in indent_check):
                pads = [ic["paddingLeft"] for ic in indent_check]
                if not (pads[0] < pads[1] < pads[2] < pads[3]):
                    failures.append(f"List paddingLeft not strictly increasing: {pads}")
            else:
                failures.append(f"Some nested list items missing: {indent_check}")

            # 6. Capture screenshots (Light & Dark) of BOTH the nested-list+math view and the H4+list view!
            if shot_dir:
                # Clear selection cleanly
                page.evaluate("() => window.getSelection()?.removeAllRanges()")
                # View A: nested lists + inline math (Light)
                page.evaluate("""() => {
                  const el = Array.from(document.querySelectorAll('.cm-line.ds-cm-h3')).find(e => e.innerText.includes('2.1'));
                  if (el) el.scrollIntoView({ block: 'start', behavior: 'instant' });
                }""")
                time.sleep(0.3)
                page.screenshot(path=str(shot_dir / "qa-light-lists-math.png"))

                # View B: H4 after Mermaid + bullet list + select H4 cleanly (Light)
                rect_h4 = page.evaluate("""() => {
                  const el = Array.from(document.querySelectorAll('.cm-line.ds-cm-h4')).find(e => e.innerText.includes('3.1'));
                  if (!el) return null;
                  el.scrollIntoView({ block: 'center', behavior: 'instant' });
                  const s = el.querySelector('.ds-md-heading') || el;
                  const r = s.getBoundingClientRect();
                  return { left: r.left, top: r.top, bottom: r.bottom };
                }""")
                time.sleep(0.25)
                if rect_h4:
                    drag_and_read(page, rect_h4["left"] + 2, (rect_h4["top"] + rect_h4["bottom"]) / 2, rect_h4["left"] + 280, (rect_h4["top"] + rect_h4["bottom"]) / 2)
                page.screenshot(path=str(shot_dir / "qa-light-h4-selected.png"))

                # Switch to Dark theme via Playground's real dark-mode checkbox
                page.locator("label", has_text="暗色").click()
                page.evaluate("() => window.getSelection()?.removeAllRanges()")
                time.sleep(0.25)
                page.evaluate("""() => {
                  const el = Array.from(document.querySelectorAll('.cm-line.ds-cm-h3')).find(e => e.innerText.includes('2.1'));
                  if (el) el.scrollIntoView({ block: 'start', behavior: 'instant' });
                }""")
                time.sleep(0.25)
                page.screenshot(path=str(shot_dir / "qa-dark-lists-math.png"))

                rect_h4_dark = page.evaluate("""() => {
                  const el = Array.from(document.querySelectorAll('.cm-line.ds-cm-h4')).find(e => e.innerText.includes('3.1'));
                  if (!el) return null;
                  el.scrollIntoView({ block: 'center', behavior: 'instant' });
                  const s = el.querySelector('.ds-md-heading') || el;
                  const r = s.getBoundingClientRect();
                  return { left: r.left, top: r.top, bottom: r.bottom };
                }""")
                time.sleep(0.25)
                if rect_h4_dark:
                    drag_and_read(page, rect_h4_dark["left"] + 2, (rect_h4_dark["top"] + rect_h4_dark["bottom"]) / 2, rect_h4_dark["left"] + 280, (rect_h4_dark["top"] + rect_h4_dark["bottom"]) / 2)
                page.screenshot(path=str(shot_dir / "qa-dark-h4-selected.png"))

            browser.close()
    finally:
        httpd.shutdown()

    if failures:
        print("\n=== QA VERIFICATION FAILED ===", file=sys.stderr)
        for f in failures:
            print(f"  - {f}", file=sys.stderr)
        return 1

    print("\n=== ALL BROWSER QA CHECKS PASSED ===")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
