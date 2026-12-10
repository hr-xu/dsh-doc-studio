/**
 * Zero-pollution incremental LaTeX compiler with automatic toolchain detection
 * (`latexmk` → `tectonic` → existing PDF fallback), single-flight per-project
 * cancellation, and last-good PDF preservation on compilation errors.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { access, copyFile, mkdir, readFile, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { resolveDocPath, resolveWorkdir } from "../paths.js";
import { parseTexLog } from "./log-parser.js";
import { discoverTexProject } from "./project.js";
import type {
  TexCompileOptions,
  TexCompileResult,
  TexDetectedEngine,
  TexEngineChoice,
  TexProjectInfo,
  TexResolvedEngine,
  TexToolchainInfo,
  TexToolchainKind,
} from "./types.js";

const EXTRA_TEX_BIN_DIRS = [
  "/Library/TeX/texbin",
  "/opt/homebrew/bin",
  "/usr/local/bin",
  join(homedir(), "Library/TinyTeX/bin/universal-darwin"),
  join(homedir(), ".TinyTeX/bin/x86_64-linux"),
  join(homedir(), ".TinyTeX/bin/aarch64-linux"),
  join(homedir(), ".cargo/bin"),
];

function buildSearchDirs(): string[] {
  const envDirs = (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":").filter(Boolean);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const d of [...envDirs, ...EXTRA_TEX_BIN_DIRS]) {
    if (!d || seen.has(d)) continue;
    seen.add(d);
    out.push(d);
  }
  return out;
}

async function findExecutable(name: string, dirs: readonly string[]): Promise<string | null> {
  const candidates = process.platform === "win32" ? [`${name}.exe`, `${name}.cmd`, name] : [name];
  for (const dir of dirs) {
    for (const c of candidates) {
      const full = join(dir, c);
      try {
        await access(full);
        const st = await stat(full);
        if (st.isFile()) return full;
      } catch {
        // continue
      }
    }
  }
  return null;
}

let cachedToolchain: TexToolchainInfo | null = null;

/** Probe local TeX toolchains once (including macOS `/Library/TeX/texbin` & Homebrew paths). */
export async function detectToolchains(force = false): Promise<TexToolchainInfo> {
  if (cachedToolchain && !force) return cachedToolchain;
  const dirs = buildSearchDirs();
  const [latexmk, pdflatex, xelatex, lualatex, tectonic, synctex] = await Promise.all([
    findExecutable("latexmk", dirs),
    findExecutable("pdflatex", dirs),
    findExecutable("xelatex", dirs),
    findExecutable("lualatex", dirs),
    findExecutable("tectonic", dirs),
    findExecutable("synctex", dirs),
  ]);
  cachedToolchain = {
    latexmk,
    pdflatex,
    xelatex,
    lualatex,
    tectonic,
    synctex,
    searchPath: dirs.join(process.platform === "win32" ? ";" : ":"),
  };
  return cachedToolchain;
}

/** Deterministic isolated cache directory for a given absolute root `.tex` path. */
export function cacheDirForRoot(absRoot: string, cacheBaseDir?: string): string {
  const hash = createHash("sha256").update(absRoot).digest("hex").slice(0, 16);
  const base = cacheBaseDir ?? join(tmpdir(), "dsh-doc-studio-tex");
  return join(base, hash);
}

async function fileVersion(absPath: string): Promise<string | null> {
  try {
    const st = await stat(absPath);
    if (!st.isFile() || st.size === 0) return null;
    return `${Math.round(st.mtimeMs)}-${st.size}`;
  } catch {
    return null;
  }
}

async function existingPath(absPath: string): Promise<string | null> {
  try {
    const st = await stat(absPath);
    return st.isFile() && st.size > 0 ? absPath : null;
  } catch {
    return null;
  }
}

function rootStem(absRoot: string): string {
  const base = basename(absRoot);
  const ext = extname(base);
  return ext ? base.slice(0, -ext.length) : base;
}

/** Locate existing sibling `<root>.pdf` + `.synctex.gz` (e.g. synced from Overleaf or CLI). */
async function findSiblingArtifacts(absRoot: string): Promise<{ pdfPath: string | null; synctexPath: string | null }> {
  const dir = dirname(absRoot);
  const stem = rootStem(absRoot);
  const pdfPath = await existingPath(join(dir, `${stem}.pdf`));
  const synctexPath =
    (await existingPath(join(dir, `${stem}.synctex.gz`))) ??
    (await existingPath(join(dir, `${stem}.synctex`)));
  return { pdfPath, synctexPath };
}

/** Locate the preserved last-good PDF & SyncTeX inside the isolated cache dir. */
async function findCachedArtifacts(cacheDir: string): Promise<{ pdfPath: string | null; synctexPath: string | null }> {
  const pdfPath = await existingPath(join(cacheDir, "last-good.pdf"));
  const synctexPath =
    (await existingPath(join(cacheDir, "last-good.synctex.gz"))) ??
    (await existingPath(join(cacheDir, "last-good.synctex")));
  return { pdfPath, synctexPath };
}

interface ActiveBuild {
  child: ChildProcess;
  cancelled: boolean;
}

/**
 * Stateful per-project compiler manager:
 *  - Isolates all build artifacts into `cacheDir` (zero Git pollution)
 *  - Cancels superseded in-flight builds for the same root `.tex`
 *  - Preserves `last-good.pdf` & `last-good.synctex.gz` so compile errors never blank the viewer
 */
export class TexCompiler {
  private readonly active = new Map<string, ActiveBuild>();
  private readonly defaultCacheBaseDir?: string;

  constructor(options?: { cacheBaseDir?: string }) {
    this.defaultCacheBaseDir = options?.cacheBaseDir;
  }

  /** Inspect project roots, dependency tree, toolchains and cached PDF state without compiling. */
  async inspectProject(
    workdir: string,
    file: string,
    preferredRoot?: string,
    cacheBaseDir?: string,
  ): Promise<TexProjectInfo> {
    const project = await discoverTexProject(workdir, file, preferredRoot);
    const tc = await detectToolchains();
    const absRoot = (await resolveDocPath(project.workdir, project.rootFile)).abs;
    const cacheDir = cacheDirForRoot(absRoot, cacheBaseDir ?? this.defaultCacheBaseDir);
    const cached = await findCachedArtifacts(cacheDir);
    const sibling = await findSiblingArtifacts(absRoot);

    const available: Array<"latexmk" | "tectonic" | "existing-pdf"> = [];
    if (tc.latexmk && (tc.pdflatex || tc.xelatex || tc.lualatex)) available.push("latexmk");
    if (tc.tectonic) available.push("tectonic");
    if (sibling.pdfPath) available.push("existing-pdf");

    const recommendedToolchain: TexToolchainKind =
      available.includes("latexmk")
        ? "latexmk"
        : available.includes("tectonic")
          ? "tectonic"
          : sibling.pdfPath
            ? "existing-pdf"
            : "none";

    const usablePdf = cached.pdfPath ?? sibling.pdfPath;
    const usableSynctex = cached.pdfPath ? cached.synctexPath : sibling.synctexPath;
    const pdfVersion = usablePdf ? await fileVersion(usablePdf) : null;

    return {
      workdir: project.workdir,
      currentFile: project.currentFile,
      rootFile: project.rootFile,
      candidateRoots: project.candidateRoots,
      projectFiles: project.projectFiles,
      detectedEngine: project.detectedEngine,
      availableToolchains: available,
      recommendedToolchain,
      hasCachedPdf: cached.pdfPath !== null,
      hasExistingPdf: sibling.pdfPath !== null,
      pdfVersion,
      synctexReady: usableSynctex !== null,
    };
  }

  /** Locate the latest usable PDF & SyncTeX file for `rootFile` (cached build preferred over sibling). */
  async resolveArtifacts(
    rawWorkdir: string,
    file: string,
    preferredRoot?: string,
    cacheBaseDir?: string,
  ): Promise<{ rootFile: string; pdfPath: string | null; synctexPath: string | null; pdfVersion: string | null }> {
    const project = await discoverTexProject(rawWorkdir, file, preferredRoot);
    const absRoot = (await resolveDocPath(project.workdir, project.rootFile)).abs;
    const cacheDir = cacheDirForRoot(absRoot, cacheBaseDir ?? this.defaultCacheBaseDir);
    const cached = await findCachedArtifacts(cacheDir);
    if (cached.pdfPath) {
      return {
        rootFile: project.rootFile,
        pdfPath: cached.pdfPath,
        synctexPath: cached.synctexPath,
        pdfVersion: await fileVersion(cached.pdfPath),
      };
    }
    const sibling = await findSiblingArtifacts(absRoot);
    return {
      rootFile: project.rootFile,
      pdfPath: sibling.pdfPath,
      synctexPath: sibling.synctexPath,
      pdfVersion: sibling.pdfPath ? await fileVersion(sibling.pdfPath) : null,
    };
  }

  /** Cancel any in-flight build for `absRoot`. */
  cancel(absRoot: string): void {
    const running = this.active.get(absRoot);
    if (!running) return;
    running.cancelled = true;
    try {
      running.child.kill("SIGTERM");
      setTimeout(() => {
        if (!running.child.killed) {
          try {
            running.child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }, 1500).unref();
    } catch {
      // ignore
    }
    this.active.delete(absRoot);
  }

  /** Cancel all active builds (called on plugin disposal). */
  dispose(): void {
    for (const key of [...this.active.keys()]) this.cancel(key);
  }

  /** Run an isolated incremental build and return structured diagnostics + preserved PDF path. */
  async compile(options: TexCompileOptions): Promise<TexCompileResult> {
    const startedAt = Date.now();
    const workdir = await resolveWorkdir(options.workdir);
    const project = await discoverTexProject(workdir, options.file, options.rootFile);
    const absRoot = (await resolveDocPath(project.workdir, project.rootFile)).abs;
    const projectDir = dirname(absRoot);
    const rootFileName = basename(absRoot);
    const stem = rootStem(absRoot);
    const cacheDir = cacheDirForRoot(absRoot, options.cacheBaseDir ?? this.defaultCacheBaseDir);
    await mkdir(cacheDir, { recursive: true });

    const tc = await detectToolchains();
    const choice: TexEngineChoice = options.engine ?? "auto";
    const { toolchain, resolvedEngine } = this.chooseToolchain(choice, project.detectedEngine, tc);

    // Fallback when no compiler binary is installed on this machine
    if (toolchain === "none") {
      const sibling = await findSiblingArtifacts(absRoot);
      const cached = await findCachedArtifacts(cacheDir);
      const usablePdf = cached.pdfPath ?? sibling.pdfPath;
      const usableSynctex = cached.pdfPath ? cached.synctexPath : sibling.synctexPath;
      if (usablePdf) {
        return {
          ok: true,
          rootFile: project.rootFile,
          engine: "existing-pdf",
          toolchain: "existing-pdf",
          pdfPath: usablePdf,
          synctexPath: usableSynctex,
          pdfVersion: await fileVersion(usablePdf),
          durationMs: Date.now() - startedAt,
          errors: [],
          warnings: [
            {
              severity: "warning",
              message: "本机未检测到 latexmk 或 tectonic，当前展示已有 PDF（只读兜底）。",
            },
          ],
          logTail: "",
          synctexReady: usableSynctex !== null,
        };
      }
      return {
        ok: false,
        rootFile: project.rootFile,
        engine: "none",
        toolchain: "none",
        pdfPath: null,
        synctexPath: null,
        pdfVersion: null,
        durationMs: Date.now() - startedAt,
        errors: [
          {
            severity: "error",
            message:
              choice === "tectonic"
                ? "未找到 tectonic，请先安装（macOS: brew install tectonic）或切换为自动引擎。"
                : "本机未检测到 latexmk / tectonic 编译器。可安装轻量 tectonic（brew install tectonic）或 TeX Live。",
          },
        ],
        warnings: [],
        logTail: "",
        synctexReady: false,
      };
    }

    // Cancel any superseded build for this root before spawning a fresh one
    this.cancel(absRoot);

    const sep = process.platform === "win32" ? ";" : ":";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: tc.searchPath,
      // Ensure bibtex/biber & `\input` find project files when `-outdir` points to cacheDir
      BIBINPUTS: `${projectDir}${sep}${cacheDir}${sep}${process.env.BIBINPUTS ?? ""}${sep}`,
      BSTINPUTS: `${projectDir}${sep}${cacheDir}${sep}${process.env.BSTINPUTS ?? ""}${sep}`,
      TEXINPUTS: `${projectDir}//${sep}${cacheDir}${sep}${process.env.TEXINPUTS ?? ""}${sep}`,
      // Never allow shell-escape via environment override
      openout_any: "p",
      // Prevent TeX's 79-column log line wrapping so `-file-line-error` paths stay intact
      max_print_line: "10000",
      error_line: "254",
      half_error_line: "238",
    };

    let cmd: string;
    let args: string[];
    if (toolchain === "latexmk") {
      cmd = tc.latexmk!;
      const engineFlag =
        resolvedEngine === "xelatex"
          ? "-xelatex"
          : resolvedEngine === "lualatex"
            ? "-lualatex"
            : "-pdf";
      const driverOpt =
        resolvedEngine === "xelatex"
          ? "-xelatex=xelatex -synctex=1 -interaction=nonstopmode -file-line-error -no-shell-escape %O %S"
          : resolvedEngine === "lualatex"
            ? "-lualatex=lualatex -synctex=1 -interaction=nonstopmode -file-line-error -no-shell-escape %O %S"
            : "-pdflatex=pdflatex -synctex=1 -interaction=nonstopmode -file-line-error -no-shell-escape %O %S";
      args = [
        engineFlag,
        driverOpt,
        "-interaction=nonstopmode",
        "-file-line-error",
        `-outdir=${cacheDir}`,
        `-auxdir=${cacheDir}`,
        rootFileName,
      ];
    } else {
      cmd = tc.tectonic!;
      args = ["-X", "compile", "-Z", "synctex", "--keep-logs", "--outdir", cacheDir, absRoot];
    }

    const timeoutMs = options.timeoutMs ?? (toolchain === "tectonic" ? 180_000 : 90_000);
    const run = await this.execBuild(absRoot, cmd, args, projectDir, env, timeoutMs);

    // Read full `.log` if produced in cacheDir (has richer `-file-line-error` details than stdout tail)
    const logPath = join(cacheDir, `${stem}.log`);
    let fileLog = "";
    try {
      fileLog = await readFile(logPath, "utf8");
    } catch {
      // no .log written yet
    }
    const combinedOutput = [run.stdout, run.stderr, fileLog].filter(Boolean).join("\n");
    const parsed = parseTexLog(combinedOutput, project.workdir, projectDir);
    const rawLogTail = (run.stdout + "\n" + run.stderr).trim().slice(-4000);

    const builtPdf = await existingPath(join(cacheDir, `${stem}.pdf`));
    const builtSynctex =
      (await existingPath(join(cacheDir, `${stem}.synctex.gz`))) ??
      (await existingPath(join(cacheDir, `${stem}.synctex`)));

    const ok = !run.cancelled && !run.timedOut && run.exitCode === 0 && builtPdf !== null;

    if (ok && builtPdf) {
      await copyFile(builtPdf, join(cacheDir, "last-good.pdf"));
      if (builtSynctex) {
        const destName = builtSynctex.endsWith(".gz") ? "last-good.synctex.gz" : "last-good.synctex";
        await copyFile(builtSynctex, join(cacheDir, destName));
      }
    }

    // Always preserve the last good PDF & SyncTeX when a build fails
    const preserved = await findCachedArtifacts(cacheDir);
    const sibling = preserved.pdfPath ? { pdfPath: null, synctexPath: null } : await findSiblingArtifacts(absRoot);
    const usablePdf = preserved.pdfPath ?? sibling.pdfPath;
    const usableSynctex = preserved.pdfPath ? preserved.synctexPath : sibling.synctexPath;
    const pdfVersion = usablePdf ? await fileVersion(usablePdf) : null;

    const errors = [...parsed.errors];
    if (run.timedOut) {
      errors.unshift({ severity: "error", message: `编译超时（超过 ${Math.round(timeoutMs / 1000)} 秒）` });
    } else if (!ok && !run.cancelled && errors.length === 0) {
      errors.push({
        severity: "error",
        message: `编译失败（退出码 ${run.exitCode ?? "unknown"}），请展开日志查看详情。`,
      });
    }

    return {
      ok,
      rootFile: project.rootFile,
      engine: resolvedEngine,
      toolchain,
      pdfPath: usablePdf,
      synctexPath: usableSynctex,
      pdfVersion,
      durationMs: Date.now() - startedAt,
      errors,
      warnings: parsed.warnings,
      logTail: rawLogTail,
      synctexReady: usableSynctex !== null,
    };
  }

  private chooseToolchain(
    choice: TexEngineChoice,
    detected: TexDetectedEngine,
    tc: TexToolchainInfo,
  ): { toolchain: TexToolchainKind; resolvedEngine: TexResolvedEngine } {
    if (choice === "tectonic") {
      return tc.tectonic
        ? { toolchain: "tectonic", resolvedEngine: "tectonic" }
        : { toolchain: "none", resolvedEngine: "none" };
    }
    const target: TexDetectedEngine = choice === "auto" ? detected : choice;
    const hasEngineBin =
      (target === "pdflatex" && tc.pdflatex) ||
      (target === "xelatex" && tc.xelatex) ||
      (target === "lualatex" && tc.lualatex);
    if (tc.latexmk && hasEngineBin) {
      return { toolchain: "latexmk", resolvedEngine: target };
    }
    if (tc.tectonic) {
      return { toolchain: "tectonic", resolvedEngine: "tectonic" };
    }
    return { toolchain: "none", resolvedEngine: "none" };
  }

  private execBuild(
    absRoot: string,
    cmd: string,
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
  ): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; cancelled: boolean }> {
    return new Promise((resolvePromise) => {
      const child = spawn(cmd, args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const entry: ActiveBuild = { child, cancelled: false };
      this.active.set(absRoot, entry);

      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const cap = 256 * 1024;
      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdout.length < cap) stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderr.length < cap) stderr += chunk.toString("utf8");
      });

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
      }, timeoutMs);
      timer.unref();

      const finish = (exitCode: number | null) => {
        clearTimeout(timer);
        if (this.active.get(absRoot) === entry) this.active.delete(absRoot);
        resolvePromise({ exitCode, stdout, stderr, timedOut, cancelled: entry.cancelled });
      };

      child.on("error", (err) => {
        stderr += `\n${err.message}`;
        finish(null);
      });
      child.on("close", (code) => finish(code));
    });
  }
}
