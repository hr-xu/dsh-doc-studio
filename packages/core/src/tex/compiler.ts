/**
 * Zero-pollution incremental LaTeX compiler with automatic toolchain detection
 * (`latexmk` → `tectonic` → existing PDF fallback), single-flight per-project
 * cancellation, and last-good PDF preservation on compilation errors.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, copyFile, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, setPriority, tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { isInside, resolveDocPath, resolveWorkdir } from "../paths.js";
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

/** Persistent isolated cache base dir (survives OS reboots so incremental `.aux`/`.bbl` & `last-good.pdf` stay warm). */
export function defaultTexCacheBaseDir(): string {
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Caches", "dsh-doc-studio", "tex");
  }
  if (process.platform === "win32") {
    return join(process.env.LOCALAPPDATA || tmpdir(), "dsh-doc-studio", "tex");
  }
  return join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "dsh-doc-studio", "tex");
}

/** Deterministic isolated cache directory for a given absolute root `.tex` path. */
export function cacheDirForRoot(absRoot: string, cacheBaseDir?: string): string {
  const hash = createHash("sha256").update(absRoot).digest("hex").slice(0, 16);
  const base = cacheBaseDir ?? defaultTexCacheBaseDir();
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

async function existingPathWithin(absPath: string, allowedRoot: string): Promise<string | null> {
  try {
    const [realRoot, realTarget, st] = await Promise.all([realpath(allowedRoot), realpath(absPath), stat(absPath)]);
    if (!st.isFile() || st.size === 0) return null;
    if (!isInside(realRoot, realTarget)) return null;
    return realTarget;
  } catch {
    return null;
  }
}

async function atomicCopyFile(src: string, dest: string): Promise<void> {
  const tmp = `${dest}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await copyFile(src, tmp);
  await rename(tmp, dest);
  await rm(tmp, { force: true }).catch(() => {});
}

const ENGINE_SENSITIVE_EXTS = [".aux", ".fls", ".fdb_latexmk", ".out", ".toc", ".bcf", ".bbl", ".blg", ".lof", ".lot", ".nav", ".snm"];

async function cleanEngineAuxArtifacts(dir: string): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await cleanEngineAuxArtifacts(full);
    } else if (entry.isFile() && !entry.name.startsWith("last-good.") && ENGINE_SENSITIVE_EXTS.some((ext) => entry.name.endsWith(ext))) {
      await rm(full, { force: true }).catch(() => {});
    }
  }
}

function rootStem(absRoot: string): string {
  const base = basename(absRoot);
  const ext = extname(base);
  return ext ? base.slice(0, -ext.length) : base;
}

/** Locate existing sibling `<root>.pdf` + `.synctex.gz` (strictly inside `workdir`). */
async function findSiblingArtifacts(absRoot: string, workdir: string): Promise<{ pdfPath: string | null; synctexPath: string | null }> {
  const dir = dirname(absRoot);
  const stem = rootStem(absRoot);
  const pdfPath = await existingPathWithin(join(dir, `${stem}.pdf`), workdir);
  const synctexPath =
    (await existingPathWithin(join(dir, `${stem}.synctex.gz`), workdir)) ??
    (await existingPathWithin(join(dir, `${stem}.synctex`), workdir));
  return { pdfPath, synctexPath };
}

/** Locate the preserved last-good PDF & SyncTeX strictly inside the isolated cache dir. */
async function findCachedArtifacts(cacheDir: string): Promise<{ pdfPath: string | null; synctexPath: string | null }> {
  const pdfPath = await existingPathWithin(join(cacheDir, "last-good.pdf"), cacheDir);
  const synctexPath =
    (await existingPathWithin(join(cacheDir, "last-good.synctex.gz"), cacheDir)) ??
    (await existingPathWithin(join(cacheDir, "last-good.synctex"), cacheDir));
  return { pdfPath, synctexPath };
}

/** Minimal environment whitelist for TeX toolchains (never leaks API keys/secrets from host env). */
function buildMinimalTexEnv(tc: TexToolchainInfo, projectDir: string, cacheDir: string): NodeJS.ProcessEnv {
  const sep = process.platform === "win32" ? ";" : ":";
  const env: NodeJS.ProcessEnv = {
    PATH: tc.searchPath,
    BIBINPUTS: `${projectDir}${sep}${cacheDir}${sep}${process.env.BIBINPUTS ?? ""}${sep}`,
    BSTINPUTS: `${projectDir}${sep}${cacheDir}${sep}${process.env.BSTINPUTS ?? ""}${sep}`,
    TEXINPUTS: `${projectDir}//${sep}${cacheDir}${sep}${process.env.TEXINPUTS ?? ""}${sep}`,
    openout_any: "p",
    max_print_line: "10000",
    error_line: "254",
    half_error_line: "238",
  };
  for (const key of ["HOME", "USER", "LANG", "LC_ALL", "TMPDIR", "TEMP", "TMP", "TEXMFHOME", "TEXMFVAR", "TEXMFCACHE", "OSFONTDIR", "FONTCONFIG_PATH", "SYSTEMROOT", "COMSPEC"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function isChildAlive(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

function killChildWithEscalation(child: ChildProcess): void {
  if (!isChildAlive(child)) return;
  try {
    child.kill("SIGTERM");
  } catch {
    // ignore
  }
  setTimeout(() => {
    if (isChildAlive(child)) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }, 1500).unref();
}

interface ActiveBuild {
  buildId?: string;
  child: ChildProcess;
  cancelled: boolean;
  done: Promise<void>;
}

/**
 * Stateful per-project compiler manager:
 *  - Isolates all build artifacts into `cacheDir` (zero Git pollution)
 *  - Serializes builds per root `.tex` and properly escalates SIGTERM -> SIGKILL
 *  - Disables project-level `.latexmkrc` (`-norc`) and uses a minimal env whitelist
 *  - Atomically publishes `last-good.pdf` & `last-good.synctex.gz`
 */
export class TexCompiler {
  private readonly active = new Map<string, ActiveBuild>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly cancelledBuildIds = new Set<string>();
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
    const sibling = await findSiblingArtifacts(absRoot, project.workdir);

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
    const sibling = await findSiblingArtifacts(absRoot, project.workdir);
    return {
      rootFile: project.rootFile,
      pdfPath: sibling.pdfPath,
      synctexPath: sibling.synctexPath,
      pdfVersion: sibling.pdfPath ? await fileVersion(sibling.pdfPath) : null,
    };
  }

  /** Cancel any in-flight build for `absRoot` (or only the specified `buildId`) and wait for exit. */
  cancel(absRoot: string, buildId?: string): Promise<boolean> {
    if (buildId) {
      this.cancelledBuildIds.add(buildId);
      if (this.cancelledBuildIds.size > 200) {
        const first = this.cancelledBuildIds.values().next().value;
        if (first) this.cancelledBuildIds.delete(first);
      }
    }
    const running = this.active.get(absRoot);
    if (!running) return Promise.resolve(Boolean(buildId));
    if (buildId && running.buildId && running.buildId !== buildId) {
      // Never kill a newer build started after the cancelled one
      return Promise.resolve(false);
    }
    running.cancelled = true;
    killChildWithEscalation(running.child);
    return running.done.then(() => true);
  }

  /** Cancel any in-flight or queued build for a given workspace file / root `.tex`. */
  async cancelForFile(rawWorkdir: string, file: string, preferredRoot?: string, buildId?: string): Promise<boolean> {
    if (buildId) this.cancelledBuildIds.add(buildId);
    const workdir = await resolveWorkdir(rawWorkdir);
    const project = await discoverTexProject(workdir, file, preferredRoot);
    const absRoot = (await resolveDocPath(project.workdir, project.rootFile)).abs;
    return this.cancel(absRoot, buildId);
  }

  /** Cancel all active builds (called on plugin disposal). */
  dispose(): void {
    for (const key of [...this.active.keys()]) void this.cancel(key);
  }

  /** Run an isolated incremental build and return structured diagnostics + preserved PDF path. */
  async compile(options: TexCompileOptions): Promise<TexCompileResult> {
    const workdir = await resolveWorkdir(options.workdir);
    const project = await discoverTexProject(workdir, options.file, options.rootFile);
    const absRoot = (await resolveDocPath(project.workdir, project.rootFile)).abs;

    if (options.buildId && this.cancelledBuildIds.has(options.buildId)) {
      return this.buildCancelledResult(project.rootFile, options.buildId, absRoot, project.workdir, options.cacheBaseDir);
    }

    // Cancel any superseded build for this root and queue strictly behind its exit so
    // concurrent saves never write simultaneously into the same cache directory.
    void this.cancel(absRoot);
    const prev = this.queues.get(absRoot) ?? Promise.resolve();
    const runPromise = prev
      .catch(() => {})
      .then(() => {
        if (options.buildId && this.cancelledBuildIds.has(options.buildId)) {
          return this.buildCancelledResult(project.rootFile, options.buildId, absRoot, project.workdir, options.cacheBaseDir);
        }
        return this.compileSerialized(options, project, absRoot);
      });
    this.queues.set(absRoot, runPromise);
    try {
      return await runPromise;
    } finally {
      if (this.queues.get(absRoot) === runPromise) this.queues.delete(absRoot);
      if (options.buildId) this.cancelledBuildIds.delete(options.buildId);
    }
  }

  private async buildCancelledResult(
    rootFile: string,
    buildId: string,
    absRoot: string,
    workdir: string,
    cacheBaseDir?: string,
  ): Promise<TexCompileResult> {
    const cacheDir = cacheDirForRoot(absRoot, cacheBaseDir ?? this.defaultCacheBaseDir);
    const preserved = await findCachedArtifacts(cacheDir);
    const sibling = preserved.pdfPath ? { pdfPath: null, synctexPath: null } : await findSiblingArtifacts(absRoot, workdir);
    const usablePdf = preserved.pdfPath ?? sibling.pdfPath;
    const usableSynctex = preserved.pdfPath ? preserved.synctexPath : sibling.synctexPath;
    return {
      ok: false,
      cancelled: true,
      buildId,
      rootFile,
      engine: "none",
      toolchain: "none",
      pdfPath: usablePdf,
      synctexPath: usableSynctex,
      pdfVersion: usablePdf ? await fileVersion(usablePdf) : null,
      durationMs: 0,
      errors: [],
      warnings: [],
      logTail: "",
      synctexReady: usableSynctex !== null,
    };
  }

  private async compileSerialized(
    options: TexCompileOptions,
    project: Awaited<ReturnType<typeof discoverTexProject>>,
    absRoot: string,
  ): Promise<TexCompileResult> {
    const startedAt = Date.now();
    const projectDir = dirname(absRoot);
    const rootFileName = basename(absRoot);
    if (rootFileName.startsWith("-")) {
      throw new Error(`unsafe root filename starting with '-': ${rootFileName}`);
    }
    const stem = rootStem(absRoot);
    const cacheDir = cacheDirForRoot(absRoot, options.cacheBaseDir ?? this.defaultCacheBaseDir);
    await mkdir(cacheDir, { recursive: true, mode: 0o700 });

    const tc = await detectToolchains();
    const choice: TexEngineChoice = options.engine ?? "auto";
    const { toolchain, resolvedEngine } = this.chooseToolchain(choice, project.detectedEngine, tc);

    // If engine changed from the previous build in this cache dir, remove stale aux/fdb files (including \include subdirs)
    const engineMarker = join(cacheDir, ".last-engine");
    const prevEngine = await readFile(engineMarker, "utf8").catch(() => "");
    if (prevEngine && prevEngine.trim() !== resolvedEngine) {
      await cleanEngineAuxArtifacts(cacheDir);
    }
    await writeFile(engineMarker, `${resolvedEngine}\n`, "utf8").catch(() => {});

    // Fallback when no compiler binary is installed on this machine
    if (toolchain === "none") {
      const sibling = await findSiblingArtifacts(absRoot, project.workdir);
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

    const env = buildMinimalTexEnv(tc, projectDir, cacheDir);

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
        // Never execute untrusted project-level `.latexmkrc` Perl scripts!
        "-norc",
        engineFlag,
        driverOpt,
        "-interaction=nonstopmode",
        "-file-line-error",
        `-outdir=${cacheDir}`,
        `-auxdir=${cacheDir}`,
        `./${rootFileName}`,
      ];
    } else {
      cmd = tc.tectonic!;
      args = ["-X", "compile", "-Z", "synctex", "--keep-logs", "--outdir", cacheDir, absRoot];
    }

    const timeoutMs = options.timeoutMs ?? (toolchain === "tectonic" ? 180_000 : 90_000);
    const run = await this.execBuild(absRoot, options.buildId, cmd, args, projectDir, env, timeoutMs);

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

    const builtPdf = await existingPathWithin(join(cacheDir, `${stem}.pdf`), cacheDir);
    const builtSynctex =
      (await existingPathWithin(join(cacheDir, `${stem}.synctex.gz`), cacheDir)) ??
      (await existingPathWithin(join(cacheDir, `${stem}.synctex`), cacheDir));

    const ok = !run.cancelled && !run.timedOut && run.exitCode === 0 && builtPdf !== null;

    if (ok && builtPdf) {
      if (builtSynctex) {
        const isGz = builtSynctex.endsWith(".gz");
        const destName = isGz ? "last-good.synctex.gz" : "last-good.synctex";
        const otherName = isGz ? "last-good.synctex" : "last-good.synctex.gz";
        await atomicCopyFile(builtSynctex, join(cacheDir, destName));
        await rm(join(cacheDir, otherName), { force: true }).catch(() => {});
      } else {
        // Never keep a stale SyncTeX from an earlier build paired with a newer PDF
        await rm(join(cacheDir, "last-good.synctex.gz"), { force: true }).catch(() => {});
        await rm(join(cacheDir, "last-good.synctex"), { force: true }).catch(() => {});
      }
      await atomicCopyFile(builtPdf, join(cacheDir, "last-good.pdf"));
    }

    // Always preserve the last good PDF & SyncTeX when a build fails
    const preserved = await findCachedArtifacts(cacheDir);
    const sibling = preserved.pdfPath ? { pdfPath: null, synctexPath: null } : await findSiblingArtifacts(absRoot, project.workdir);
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
      ...(run.cancelled ? { cancelled: true } : {}),
      ...(options.buildId ? { buildId: options.buildId } : {}),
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
    buildId: string | undefined,
    cmd: string,
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
  ): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; cancelled: boolean }> {
    return new Promise((resolvePromise) => {
      if (buildId && this.cancelledBuildIds.has(buildId)) {
        resolvePromise({ exitCode: null, stdout: "", stderr: "", timedOut: false, cancelled: true });
        return;
      }
      const child = spawn(cmd, args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      // Lower background TeX compiler priority so foreground UI & typing never stutter
      if (process.platform !== "win32" && typeof child.pid === "number") {
        try {
          setPriority(child.pid, 10);
        } catch {
          // ignore if OS/sandbox restricts priority changes
        }
      }
      let resolveDone!: () => void;
      const done = new Promise<void>((r) => {
        resolveDone = r;
      });
      const entry: ActiveBuild = { ...(buildId ? { buildId } : {}), child, cancelled: false, done };
      this.active.set(absRoot, entry);

      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;
      const cap = 256 * 1024;
      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdout.length < cap) stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderr.length < cap) stderr += chunk.toString("utf8");
      });

      const timer = setTimeout(() => {
        timedOut = true;
        killChildWithEscalation(child);
      }, timeoutMs);
      timer.unref();

      const finish = (exitCode: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.active.get(absRoot) === entry) this.active.delete(absRoot);
        resolveDone();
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
