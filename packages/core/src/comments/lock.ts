/**
 * Concurrency guards for comment/document mutations.
 *
 *  - `serialize`: in-process, per key (one document) — requests through one CommentService
 *    (HTTP routes + DSH tools) never interleave their read-modify-write.
 *  - `withFileLock`: cross-process advisory lock (`<file>.ds-lock`, created with O_EXCL) so the
 *    Host process and an external stdio MCP process take turns on the same document/sidecar.
 *
 *  Lock ownership rules:
 *  - The holder writes `<pid>:<random token>` into the lock file and only ever removes a lock
 *    that still carries its own token (rename-then-verify), so it cannot release a successor's lock.
 *  - A waiting process only breaks a lock when (a) it is older than `staleMs`, (b) it names no
 *    live process (`pid` dead / unreadable), and (c) the token it inspected is still the one it
 *    moves away; a live holder is never interrupted regardless of age.
 */
import { open, readFile, rename, rm, stat, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";

const tails = new Map<string, Promise<unknown>>();

/** Run `fn` after every earlier call with the same key has settled. */
export function serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (tails.get(key) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => {});
  tails.set(key, tail);
  void tail.then(() => {
    if (tails.get(key) === tail) tails.delete(key);
  });
  return run;
}

export class LockError extends Error {
  readonly status = 423;
  readonly code = "LOCK_TIMEOUT";
  constructor(message: string) {
    super(message);
    this.name = "LockError";
  }
}

export interface FileLockOptions {
  /** How long to wait for the holder before giving up. */
  timeoutMs?: number;
  /** A lock whose holder process is gone is breakable once it is older than this. */
  staleMs?: number;
  pollMs?: number;
  now?: () => number;
  /** Injectable for tests: is the given pid alive? */
  isAlive?: (pid: number) => boolean;
}

export function lockPathFor(abs: string): string {
  return `${abs}.ds-lock`;
}

interface LockInfo {
  raw: string;
  pid?: number;
  mtimeMs: number;
}

async function inspect(lockPath: string): Promise<LockInfo | undefined> {
  try {
    const [raw, st] = await Promise.all([readFile(lockPath, "utf8"), stat(lockPath)]);
    const pid = Number.parseInt(raw.split(":")[0] ?? "", 10);
    return { raw: raw.trim(), pid: Number.isInteger(pid) && pid > 0 ? pid : undefined, mtimeMs: st.mtimeMs };
  } catch {
    return undefined; // released meanwhile
  }
}

export function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function withFileLock<T>(abs: string, fn: () => Promise<T>, options: FileLockOptions = {}): Promise<T> {
  const lockPath = lockPathFor(abs);
  const timeoutMs = options.timeoutMs ?? 5000;
  const staleMs = options.staleMs ?? 5000;
  const pollMs = options.pollMs ?? 10;
  const now = options.now ?? Date.now;
  const isAlive = options.isAlive ?? defaultIsAlive;
  const token = `${process.pid}:${randomUUID()}`;
  const deadline = now() + timeoutMs;
  let attempt = 0;

  const acquire = async (): Promise<boolean> => {
    try {
      const handle = await open(lockPath, "wx");
      await handle.writeFile(token);
      await handle.close();
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      return false;
    }
  };

  while (!(await acquire())) {
    const info = await inspect(lockPath);
    if (!info) continue; // holder released it between our two calls
    const holderAlive = info.pid !== undefined && isAlive(info.pid);
    const expired = now() - info.mtimeMs > staleMs;
    if (holderAlive || !expired) {
      if (now() >= deadline) {
        throw new LockError(`another process holds the lock on ${abs} (${attempt + 1} attempts)`);
      }
      attempt++;
      await new Promise((resolve) => setTimeout(resolve, pollMs * Math.min(attempt, 10)));
      continue;
    }
    // Dead holder, expired: move the inspected lock away and verify it is still the one we saw.
    const moved = `${lockPath}.${process.pid}.stale`;
    await rm(moved, { force: true });
    try {
      await rename(lockPath, moved);
    } catch {
      continue; // someone else broke/released it first
    }
    const movedInfo = await inspect(moved);
    await rm(moved, { force: true });
    if (movedInfo?.raw !== info.raw) continue; // a successor's lock was moved: let them re-create it
  }

  try {
    return await fn();
  } finally {
    await release(lockPath, token);
  }
}

/** Remove the lock only when it is still ours; otherwise restore it untouched. */
async function release(lockPath: string, token: string): Promise<void> {
  const parked = `${lockPath}.${process.pid}.release`;
  try {
    await rename(lockPath, parked);
  } catch {
    return; // already gone
  }
  try {
    const raw = (await readFile(parked, "utf8")).trim();
    if (raw === token) {
      await rm(parked, { force: true });
      return;
    }
    // Not ours (we were superseded): put it back for its real owner.
    await rename(parked, lockPath).catch(() => rm(parked, { force: true }));
  } catch {
    await rm(parked, { force: true });
  }
}

/** For tests/diagnostics: the lock token, or undefined when unlocked. */
export async function readLockHolder(abs: string): Promise<string | undefined> {
  try {
    return (await readFile(lockPathFor(abs), "utf8")).trim();
  } catch {
    return undefined;
  }
}
