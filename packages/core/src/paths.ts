/**
 * Workdir-bound path resolution with traversal protection.
 */
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

export class PathError extends Error {
  readonly code = "DOC_STUDIO_PATH";
  /** HTTP status this failure maps to. */
  readonly status = 400;

  constructor(message: string) {
    super(message);
    this.name = "PathError";
  }
}

export function toPosix(p: string): string {
  return p.split(sep).join("/");
}

/** True when `child` is `parent` itself or below it (both absolute, resolved). */
export function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Canonicalise a workspace root: must exist and be a directory; symlinks are resolved.
 * @throws PathError when missing, not a directory, or not absolute.
 */
export async function resolveWorkdir(workdir: string): Promise<string> {
  if (!isAbsolute(workdir)) throw new PathError(`workdir must be absolute: ${workdir}`);
  let real: string;
  try {
    const st = await stat(workdir);
    if (!st.isDirectory()) throw new PathError(`workdir is not a directory: ${workdir}`);
    real = await realpath(workdir);
  } catch (error) {
    if (error instanceof PathError) throw error;
    throw new PathError(`workdir not accessible: ${workdir}`);
  }
  return real;
}

/**
 * Resolve a workspace-relative document path, refusing `..`, absolute paths and
 * symlink escapes (the nearest existing ancestor is realpath'd).
 * @returns absolute path and the workspace-relative POSIX path.
 */
export async function resolveDocPath(workdir: string, file: string): Promise<{ abs: string; rel: string }> {
  // Tolerate an absolute path when it names a file inside the workspace (symlinked forms resolved).
  if (isAbsolute(file)) {
    let real = resolve(file);
    try {
      real = await realpath(file);
    } catch {
      // file does not exist yet; fall back to the lexical path
    }
    if (isInside(workdir, real)) file = toPosix(relative(workdir, real));
  }
  if (isAbsolute(file)) throw new PathError(`file must be workspace-relative or inside the workspace: ${file}`);
  const normalized = toPosix(file).replace(/^\.\//, "");
  if (normalized === "" || normalized.split("/").some((seg) => seg === ".." || seg === "")) {
    throw new PathError(`invalid file path: ${file}`);
  }
  const abs = resolve(workdir, normalized);
  if (!isInside(workdir, abs)) throw new PathError(`file escapes workdir: ${file}`);
  if (!(await realpathWithin(workdir, abs))) throw new PathError(`file escapes workdir through a symlink: ${file}`);
  return { abs, rel: toPosix(relative(workdir, abs)) };
}

/** realpath the nearest existing ancestor of `target` and require it to stay inside `root`. */
async function realpathWithin(root: string, target: string): Promise<boolean> {
  let current = target;
  for (;;) {
    try {
      return isInside(root, await realpath(current));
    } catch {
      const parent = resolve(current, "..");
      if (parent === current) return false;
      current = parent;
    }
  }
}

/** Stable short id: time-ordered, 10 base36 chars from random bytes. */
export function shortId(prefix: string): string {
  const time = Date.now().toString(36).padStart(8, "0").slice(-8);
  const rand = Math.floor(Math.random() * 36 ** 4).toString(36).padStart(4, "0");
  return `${prefix}_${time}${rand}`;
}
