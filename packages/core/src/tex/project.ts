/**
 * Multi-file LaTeX project discovery:
 *  - Root `.tex` detection (`% !TEX root`, `\documentclass`, common names, ancestor scan)
 *  - Recursive `\input` / `\include` / `\subfile` / `\import` dependency graph
 *  - Engine inference (English conference default `pdflatex`, auto-switch to `xelatex` for CJK)
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, extname, posix, resolve } from "node:path";
import { isInside, resolveDocPath, resolveWorkdir, toPosix } from "../paths.js";
import type { TexDetectedEngine } from "./types.js";

const PREFERRED_ROOT_NAMES = new Set([
  "main.tex",
  "paper.tex",
  "ms.tex",
  "root.tex",
  "thesis.tex",
  "manuscript.tex",
  "article.tex",
]);

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".ds-comments",
  ".ds-tex-build",
  "dist",
  "build",
  "out",
  ".venv",
  "__pycache__",
]);

/** Strip unescaped LaTeX `%` line comments while keeping line count intact. */
export function stripTexComments(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      for (let i = 0; i < line.length; i++) {
        if (line[i] === "%") {
          let slashes = 0;
          for (let j = i - 1; j >= 0 && line[j] === "\\"; j--) slashes++;
          if (slashes % 2 === 0) return line.slice(0, i);
        }
      }
      return line;
    })
    .join("\n");
}

/** Parse `% !TEX root = <path>` from the top 25 lines of a `.tex` file. */
export function parseMagicRoot(text: string): string | null {
  const head = text.split("\n", 25);
  for (const line of head) {
    const m = /^\s*%\s*!TEX\s+root\s*=\s*(.+?)\s*$/i.exec(line);
    if (m?.[1]) return m[1].trim().replace(/^["']|["']$/g, "");
  }
  return null;
}

/** Parse `% !TEX program = <engine>` or `% !TEX TS-program = <engine>` from the top 25 lines. */
export function parseMagicProgram(text: string): TexDetectedEngine | null {
  const head = text.split("\n", 25);
  for (const line of head) {
    const m = /^\s*%\s*!(?:TEX|TeX)\s+(?:TS-)?program\s*=\s*([a-zA-Z0-9_-]+)/i.exec(line);
    if (!m?.[1]) continue;
    const raw = m[1].toLowerCase();
    if (raw.includes("xelatex")) return "xelatex";
    if (raw.includes("lualatex")) return "lualatex";
    if (raw.includes("pdflatex")) return "pdflatex";
  }
  return null;
}

/** True when a `.tex` file declares `\documentclass`. */
export function hasDocumentClass(text: string): boolean {
  return /\\documentclass\b/.test(stripTexComments(text));
}

/**
 * Infer the LaTeX engine for a project:
 *  - Respects `% !TEX program = ...` when explicitly specified.
 *  - Auto-switches to `xelatex` when CJK / Unicode font packages are present (`ctex`, `xeCJK`, `fontspec`).
 *  - Defaults to `pdflatex` (standard for English conference templates like NeurIPS / ICML / ACL / IEEE).
 */
export function detectTexEngine(rootText: string, extraPreambleTexts: readonly string[] = []): TexDetectedEngine {
  const magic = parseMagicProgram(rootText);
  if (magic) return magic;
  const combined = [rootText, ...extraPreambleTexts].map(stripTexComments).join("\n");
  if (/\\documentclass(?:\[[^\]]*\])?\{ctex(?:art|rep|book|beamer)\}/.test(combined)) return "xelatex";
  if (/\\usepackage(?:\[[^\]]*\])?\{[^}]*\b(?:ctex|xeCJK|CJKutf8x|fontspec)\b[^}]*\}/.test(combined)) return "xelatex";
  if (/\\RequirePackage(?:\[[^\]]*\])?\{[^}]*\b(?:ctex|xeCJK|fontspec)\b[^}]*\}/.test(combined)) return "xelatex";
  return "pdflatex";
}

/** Extract relative `.tex` targets referenced via `\input`, `\include`, `\subfile`, or `\import` / `\subimport`. */
export function extractTexIncludes(text: string): string[] {
  const clean = stripTexComments(text);
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const trimmed = raw.trim().replace(/^["']|["']$/g, "");
    if (!trimmed || trimmed.includes("\\")) return;
    if (seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };

  for (const m of clean.matchAll(/\\(?:input|include|subfile)\s*\{([^}]+)\}/g)) {
    if (m[1]) push(m[1]);
  }
  for (const m of clean.matchAll(/\\(?:sub)?import\s*\{([^}]+)\}\s*\{([^}]+)\}/g)) {
    if (m[1] && m[2]) {
      const joined = posix.join(m[1].trim(), m[2].trim());
      push(joined);
    }
  }
  return out;
}

async function readTextSafe(absPath: string): Promise<string | null> {
  try {
    return await readFile(absPath, "utf8");
  } catch {
    return null;
  }
}

async function findTexFilesInDir(dir: string, maxDepth: number, acc: string[]): Promise<void> {
  if (maxDepth < 0) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
    const full = resolve(dir, entry.name);
    if (entry.isFile() && extname(entry.name).toLowerCase() === ".tex") {
      acc.push(full);
    } else if (entry.isDirectory() && maxDepth > 0) {
      await findTexFilesInDir(full, maxDepth - 1, acc);
    }
  }
}

async function resolveIncludeTarget(workdir: string, rootDir: string, currentDir: string, spec: string): Promise<{ abs: string; rel: string } | null> {
  const candidates: string[] = [];
  const withExt = extname(spec).toLowerCase() === ".tex" ? [spec] : [`${spec}.tex`, spec];
  for (const base of [rootDir, currentDir]) {
    for (const name of withExt) {
      candidates.push(resolve(base, name));
    }
  }
  for (const abs of candidates) {
    if (!isInside(workdir, abs)) continue;
    try {
      const st = await stat(abs);
      if (!st.isFile()) continue;
      return await resolveDocPath(workdir, abs);
    } catch {
      // try next candidate
    }
  }
  return null;
}

export interface DiscoveredTexProject {
  workdir: string;
  currentFile: string;
  rootFile: string;
  candidateRoots: string[];
  projectFiles: string[];
  detectedEngine: TexDetectedEngine;
}

/**
 * Discover the root `.tex` file, candidate roots, recursive `\input` dependency tree,
 * and inferred engine for any `.tex` file inside `workdir`.
 */
export async function discoverTexProject(
  rawWorkdir: string,
  file: string,
  preferredRoot?: string,
): Promise<DiscoveredTexProject> {
  const workdir = await resolveWorkdir(rawWorkdir);
  const current = await resolveDocPath(workdir, file);
  const currentText = (await readTextSafe(current.abs)) ?? "";

  // Collect candidate roots in up to 3 ancestor levels (staying inside workdir).
  const candidateMap = new Map<string, { rel: string; score: number; mtimeMs: number }>();
  const addCandidate = async (abs: string, bonus = 0): Promise<string | null> => {
    if (!isInside(workdir, abs)) return null;
    try {
      const st = await stat(abs);
      if (!st.isFile()) return null;
      const resolved = await resolveDocPath(workdir, abs);
      const text = await readTextSafe(resolved.abs);
      if (!text || !hasDocumentClass(text)) return null;
      const baseName = posix.basename(resolved.rel).toLowerCase();
      const score = bonus + (PREFERRED_ROOT_NAMES.has(baseName) ? 100 : 0) - resolved.rel.split("/").length * 5;
      const prev = candidateMap.get(resolved.rel);
      if (!prev || score > prev.score) {
        candidateMap.set(resolved.rel, { rel: resolved.rel, score, mtimeMs: st.mtimeMs });
      }
      return resolved.rel;
    } catch {
      return null;
    }
  };

  // 1. Explicit preferred root
  let rootRel: string | null = null;
  if (preferredRoot) {
    try {
      const pref = await resolveDocPath(workdir, preferredRoot);
      const st = await stat(pref.abs);
      if (st.isFile()) {
        rootRel = pref.rel;
        await addCandidate(pref.abs, 500);
      }
    } catch {
      // fall through to automatic detection
    }
  }

  // 2. `% !TEX root = ...` inside the opened file
  if (!rootRel) {
    const magicRoot = parseMagicRoot(currentText);
    if (magicRoot) {
      const absMagic = resolve(dirname(current.abs), magicRoot);
      const added = await addCandidate(absMagic, 400);
      if (added) {
        rootRel = added;
      } else if (isInside(workdir, absMagic)) {
        try {
          const resolved = await resolveDocPath(workdir, absMagic);
          const st = await stat(resolved.abs);
          if (st.isFile()) rootRel = resolved.rel;
        } catch {
          // ignore broken magic root
        }
      }
    }
  }

  // 3. Current file itself has `\documentclass`
  if (hasDocumentClass(currentText)) {
    const added = await addCandidate(current.abs, 300);
    if (!rootRel && added) rootRel = added;
  }

  // 4. Scan current directory and up to 3 parent directories within workdir for root candidates
  let scanDir = dirname(current.abs);
  for (let up = 0; up <= 3; up++) {
    if (!isInside(workdir, scanDir)) break;
    const found: string[] = [];
    await findTexFilesInDir(scanDir, up === 0 ? 1 : 0, found);
    for (const f of found) {
      await addCandidate(f, 200 - up * 25);
    }
    if (scanDir === workdir) break;
    const parent = dirname(scanDir);
    if (parent === scanDir) break;
    scanDir = parent;
  }

  const sortedCandidates = [...candidateMap.values()]
    .sort((a, b) => b.score - a.score || b.mtimeMs - a.mtimeMs || a.rel.localeCompare(b.rel))
    .map((c) => c.rel);

  if (!rootRel) {
    rootRel = sortedCandidates[0] ?? current.rel;
  }
  const candidateRoots = sortedCandidates.includes(rootRel)
    ? [rootRel, ...sortedCandidates.filter((r) => r !== rootRel)]
    : [rootRel, ...sortedCandidates];

  // Walk recursive `\input` / `\include` / `\subfile` tree from rootFile
  const rootResolved = await resolveDocPath(workdir, rootRel);
  const rootDir = dirname(rootResolved.abs);
  const projectFiles: string[] = [];
  const visited = new Set<string>();
  const preambleTexts: string[] = [];
  let rootText = "";

  const walk = async (abs: string, rel: string, isRoot: boolean): Promise<void> => {
    if (visited.has(rel)) return;
    visited.add(rel);
    projectFiles.push(rel);
    const text = (await readTextSafe(abs)) ?? "";
    if (isRoot) rootText = text;
    const beginDocIdx = isRoot ? text.indexOf("\\begin{document}") : -1;
    const preambleSlice = beginDocIdx >= 0 ? text.slice(0, beginDocIdx) : isRoot ? text : "";
    const preambleIncludes = isRoot ? new Set(extractTexIncludes(preambleSlice)) : new Set<string>();
    const includes = extractTexIncludes(text);
    for (const spec of includes) {
      const target = await resolveIncludeTarget(workdir, rootDir, dirname(abs), spec);
      if (!target) continue;
      if (isRoot && preambleIncludes.has(spec)) {
        const pt = await readTextSafe(target.abs);
        if (pt) preambleTexts.push(pt);
      }
      await walk(target.abs, target.rel, false);
    }
  };

  await walk(rootResolved.abs, rootResolved.rel, true);
  if (!visited.has(current.rel)) projectFiles.push(current.rel);

  const detectedEngine = detectTexEngine(rootText || currentText, preambleTexts);

  return {
    workdir,
    currentFile: current.rel,
    rootFile: rootResolved.rel,
    candidateRoots,
    projectFiles,
    detectedEngine,
  };
}
