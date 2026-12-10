/**
 * Structured parser for LaTeX / latexmk / Tectonic compiler logs (`-file-line-error` + classic `!` errors).
 */
import { isAbsolute, relative, resolve } from "node:path";
import { isInside, toPosix } from "../paths.js";
import type { TexDiagnostic } from "./types.js";

function normalizeLogFile(rawPath: string, workdir: string, projectDir: string): string | undefined {
  const cleaned = rawPath.trim().replace(/^["']|["']$/g, "");
  if (!cleaned) return undefined;
  const abs = isAbsolute(cleaned) ? resolve(cleaned) : resolve(projectDir, cleaned);
  if (isInside(workdir, abs)) return toPosix(relative(workdir, abs));
  return toPosix(cleaned.replace(/^\.\//, ""));
}

/**
 * Parse errors and high-signal warnings from TeX stdout/stderr or `.log` content.
 */
export function parseTexLog(
  logText: string,
  workdir: string,
  projectDir: string,
): { errors: TexDiagnostic[]; warnings: TexDiagnostic[] } {
  const rawLines = logText.replace(/\r\n/g, "\n").split("\n");
  // Rejoin TeX's 79-char hard-wrapped lines when a file-line-error path was split across lines.
  const lines: string[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const cur = rawLines[i] ?? "";
    if (lines.length > 0) {
      const prev = lines[lines.length - 1]!;
      if (prev.length === 79 && /^[^\s:]+\.(?:tex|sty|cls|bib|bbl):\d+:/.test(cur)) {
        lines[lines.length - 1] = prev + cur;
        continue;
      }
    }
    lines.push(cur);
  }
  const errors: TexDiagnostic[] = [];
  const warnings: TexDiagnostic[] = [];
  const seenErrors = new Set<string>();
  const seenWarnings = new Set<string>();

  const pushError = (diag: TexDiagnostic) => {
    const key = `${diag.file ?? ""}:${diag.line ?? ""}:${diag.message}`;
    if (seenErrors.has(key)) return;
    seenErrors.add(key);
    errors.push(diag);
  };

  const pushWarning = (diag: TexDiagnostic) => {
    if (warnings.length >= 40) return;
    const key = `${diag.file ?? ""}:${diag.line ?? ""}:${diag.message}`;
    if (seenWarnings.has(key)) return;
    seenWarnings.add(key);
    warnings.push(diag);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";

    // 1. `-file-line-error` style: `./sections/method.tex:42: Undefined control sequence.`
    const fle = /^((?:\.{0,2}\/|\/)?[^\s:]+\.(?:tex|sty|cls|bib|bbl)):(\d+):\s*(.+)$/.exec(line);
    if (fle) {
      const file = normalizeLogFile(fle[1]!, workdir, projectDir);
      const lineNum = Number(fle[2]);
      let msg = fle[3]!.trim();
      const next = lines[i + 1]?.trim();
      if (next && !next.startsWith("l.") && !/^[^\s:]+\.(?:tex|sty|cls):/.test(next) && msg.endsWith(".")) {
        // Keep short continuation detail (e.g. `l.42 \badcmd` or missing token)
        if (next.startsWith("\\") || next.length <= 80) msg = `${msg} ${next}`;
      }
      pushError({ severity: "error", file, line: Number.isFinite(lineNum) ? lineNum : undefined, message: msg, raw: line });
      continue;
    }

    // 2. Tectonic style: `error: main.tex:12: ...` or `error: ...`
    const tect = /^error:\s*(?:((?:\.{0,2}\/|\/)?[^\s:]+\.(?:tex|sty|cls|bib)):(\d+):\s*)?(.+)$/.exec(line);
    if (tect) {
      const file = tect[1] ? normalizeLogFile(tect[1], workdir, projectDir) : undefined;
      const lineNum = tect[2] ? Number(tect[2]) : undefined;
      pushError({ severity: "error", file, line: lineNum, message: tect[3]!.trim(), raw: line });
      continue;
    }

    // 3. Classic TeX `! ` error line followed by `l.<num>`
    if (line.startsWith("! ") && !line.startsWith("!  ==> Fatal error occurred")) {
      const message = line.slice(2).trim();
      let lineNum: number | undefined;
      for (let j = i + 1; j < Math.min(lines.length, i + 6); j++) {
        const lm = /^l\.(\d+)\b/.exec(lines[j] ?? "");
        if (lm) {
          lineNum = Number(lm[1]);
          break;
        }
      }
      // Avoid duplicating an error already captured on the exact same line via `-file-line-error`
      const dupLine = lineNum !== undefined && errors.some((e) => e.line === lineNum && e.message.includes(message.slice(0, 20)));
      if (!dupLine) {
        pushError({ severity: "error", line: lineNum, message, raw: line });
      }
      continue;
    }

    // 4. High-signal LaTeX / Package / BibTeX warnings (skip Overfull/Underfull box noise)
    const warn = /^(?:LaTeX|Package\s+[\w-]+|Class\s+[\w-]+)\s+Warning:\s*(.+)$/.exec(line);
    if (warn) {
      const msg = warn[1]!.trim();
      const lineMatch = /on input line (\d+)/.exec(msg);
      pushWarning({
        severity: "warning",
        line: lineMatch ? Number(lineMatch[1]) : undefined,
        message: msg,
        raw: line,
      });
    }
  }

  return { errors, warnings };
}
