/**
 * HistoryStore — content-addressed gzipped snapshots + per-doc append-only JSONL log
 * inside `<workdir>/.ds-comments/.history/`.
 *
 * Cloud-drive safe (OneDrive / iCloud):
 *   - `objects/<xx>/<sha256>.gz` are immutable write-once files.
 *   - `docs/<docKey>.jsonl` are per-document append-only logs (compacted atomically on prune/coalesce).
 *   - Never writes `.json` files inside `.ds-comments/`, so `watchComments` never fires.
 */
import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);
import { SIDECAR_DIR } from "../comments/schema.js";
import { serialize, withFileLock } from "../comments/lock.js";
import { isInside, shortId, toPosix } from "../paths.js";
import { computeLineDiffStats, countLines } from "./diff-stats.js";
import {
  DEFAULT_GC_GRACE_MS,
  DEFAULT_MANUAL_COALESCE_LINES,
  DEFAULT_MANUAL_COALESCE_MS,
  DEFAULT_MAX_AUTO_SNAPSHOTS,
  HISTORY_DIR,
  MAX_SNAPSHOT_BYTES,
  MilestoneGroupSchema,
  SnapshotEntrySchema,
  type HistoryListOptions,
  type HistoryRecordOptions,
  type MilestoneGroup,
  type SnapshotEntry,
} from "./types.js";

type LogRecord =
  | { kind: "snapshot"; entry: SnapshotEntry }
  | { kind: "patch"; id: string; pinned?: boolean; label?: string | null };

export interface HistoryStoreOptions {
  maxAutoSnapshots?: number;
  manualCoalesceMs?: number;
  manualCoalesceLines?: number;
  gcGraceMs?: number;
}

export function historyRoot(workdir: string): string {
  return join(workdir, SIDECAR_DIR, HISTORY_DIR);
}

export function docKeyOf(relFile: string): string {
  return createHash("sha256").update(toPosix(relFile), "utf8").digest("hex").slice(0, 16);
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function isWithinRealDir(rootDir: string, targetPath: string): Promise<boolean> {
  try {
    const realRoot = await realpath(rootDir);
    let cur = targetPath;
    for (;;) {
      try {
        return isInside(realRoot, await realpath(cur));
      } catch {
        const parent = dirname(cur);
        if (parent === cur) return false;
        cur = parent;
      }
    }
  } catch {
    return false;
  }
}

async function atomicWriteBytes(abs: string, data: Buffer | string): Promise<void> {
  await mkdir(dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, abs);
  await rm(tmp, { force: true }).catch(() => {});
}

export class HistoryStore {
  private readonly maxAutoSnapshots: number;
  private readonly manualCoalesceMs: number;
  private readonly manualCoalesceLines: number;
  private readonly gcGraceMs: number;

  constructor(options: HistoryStoreOptions = {}) {
    this.maxAutoSnapshots = options.maxAutoSnapshots ?? DEFAULT_MAX_AUTO_SNAPSHOTS;
    this.manualCoalesceMs = options.manualCoalesceMs ?? DEFAULT_MANUAL_COALESCE_MS;
    this.manualCoalesceLines = options.manualCoalesceLines ?? DEFAULT_MANUAL_COALESCE_LINES;
    this.gcGraceMs = options.gcGraceMs ?? DEFAULT_GC_GRACE_MS;
  }

  private objectPath(workdir: string, contentHash: string): string {
    return join(historyRoot(workdir), "objects", contentHash.slice(0, 2), `${contentHash}.gz`);
  }

  private docLogPath(workdir: string, relFile: string): string {
    return join(historyRoot(workdir), "docs", `${docKeyOf(relFile)}.jsonl`);
  }

  private milestonesPath(workdir: string): string {
    return join(historyRoot(workdir), "milestones.jsonl");
  }

  /** Write immutable gzipped content blob once (idempotent if already present, symlink-guarded). */
  async writeObject(workdir: string, content: string, hash = sha256(content)): Promise<string> {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("invalid content hash");
    const abs = this.objectPath(workdir, hash);
    if (!(await isWithinRealDir(workdir, abs))) {
      throw new Error("history object escapes workdir through a symlink");
    }
    try {
      const st = await stat(abs);
      if (st.isFile() && st.size > 0) return hash;
    } catch {
      // not yet present
    }
    const gz = await gzipAsync(Buffer.from(content, "utf8"), { level: 6 });
    await atomicWriteBytes(abs, gz);
    return hash;
  }

  async readObject(workdir: string, contentHash: string): Promise<string | undefined> {
    if (!/^[a-f0-9]{64}$/.test(contentHash)) return undefined;
    const abs = this.objectPath(workdir, contentHash);
    if (!(await isWithinRealDir(workdir, abs))) return undefined;
    try {
      const gz = await readFile(abs);
      const text = (await gunzipAsync(gz, { maxOutputLength: MAX_SNAPSHOT_BYTES })).toString("utf8");
      if (sha256(text) !== contentHash) return undefined;
      return text;
    } catch {
      return undefined;
    }
  }

  /** Parse a document's JSONL log into ordered (oldest -> newest) snapshot entries. Malformed lines are skipped. */
  private async readDocEntries(workdir: string, relFile: string): Promise<SnapshotEntry[]> {
    let raw: string;
    try {
      raw = await readFile(this.docLogPath(workdir, relFile), "utf8");
    } catch {
      return [];
    }
    const byId = new Map<string, SnapshotEntry>();
    const order: string[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object") continue;
      const rec = parsed as Record<string, unknown>;
      if (rec.kind === "snapshot") {
        const valid = SnapshotEntrySchema.safeParse(rec.entry);
        if (!valid.success) continue;
        if (!byId.has(valid.data.id)) order.push(valid.data.id);
        byId.set(valid.data.id, valid.data);
      } else if (rec.kind === "patch" && typeof rec.id === "string") {
        const existing = byId.get(rec.id);
        if (!existing) continue;
        const next: SnapshotEntry = { ...existing };
        if (typeof rec.pinned === "boolean") {
          if (rec.pinned) next.pinned = true;
          else delete next.pinned;
        }
        if (rec.label === null) {
          delete next.label;
        } else if (typeof rec.label === "string") {
          const clean = rec.label.trim().slice(0, 120);
          if (clean) next.label = clean;
          else delete next.label;
        }
        byId.set(rec.id, next);
      }
    }
    return order.map((id) => byId.get(id)!).filter(Boolean);
  }

  private async writeCompactDocLog(workdir: string, relFile: string, entries: SnapshotEntry[]): Promise<void> {
    const abs = this.docLogPath(workdir, relFile);
    const body = entries.map((entry) => JSON.stringify({ kind: "snapshot", entry } satisfies LogRecord)).join("\n") + (entries.length ? "\n" : "");
    await atomicWriteBytes(abs, body);
  }

  private async appendDocRecord(workdir: string, relFile: string, record: LogRecord): Promise<void> {
    const abs = this.docLogPath(workdir, relFile);
    await mkdir(dirname(abs), { recursive: true });
    await appendFile(abs, `${JSON.stringify(record)}\n`, "utf8");
  }

  /** Record a snapshot with dedup, manual-window coalescing, and automatic retention pruning. */
  async record(workdir: string, relFile: string, content: string, options: HistoryRecordOptions): Promise<SnapshotEntry | null> {
    const rel = toPosix(relFile);
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > MAX_SNAPSHOT_BYTES) return null;

    const logAbs = this.docLogPath(workdir, rel);
    if (!(await isWithinRealDir(workdir, logAbs))) {
      throw new Error("history index escapes workdir through a symlink");
    }
    await mkdir(dirname(logAbs), { recursive: true });
    if (!(await isWithinRealDir(workdir, logAbs))) {
      throw new Error("history index escapes workdir through a symlink");
    }
    return serialize(`history::${workdir}::${rel}`, () =>
      withFileLock(logAbs, async () => {
      const entries = await this.readDocEntries(workdir, rel);
      const latest = entries[entries.length - 1];
      const hash = sha256(content);
      const now = options.now ?? new Date();
      const nowIso = now.toISOString();

      // Deduplicate identical consecutive content unless explicitly forced (e.g. creating a milestone).
      if (!options.force && latest && latest.contentHash === hash) {
        if (options.pinned && !latest.pinned) {
          const updated: SnapshotEntry = {
            ...latest,
            pinned: true,
            ...(options.label ? { label: options.label.trim().slice(0, 120) } : {}),
            ...(options.groupId ? { groupId: options.groupId } : {}),
          };
          entries[entries.length - 1] = updated;
          await this.writeCompactDocLog(workdir, rel, entries);
          return updated;
        }
        return latest;
      }

      await this.writeObject(workdir, content, hash);

      // Determine previous baseline content for diff stats & manual coalescing.
      let coalesced = false;
      let prevForDiff: SnapshotEntry | undefined = latest;
      if (
        options.reason === "manual" &&
        !options.pinned &&
        !options.force &&
        latest &&
        latest.reason === "manual" &&
        !latest.pinned &&
        !latest.label
      ) {
        const elapsed = now.getTime() - Date.parse(latest.createdAt);
        if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < this.manualCoalesceMs) {
          const latestText = await this.readObject(workdir, latest.contentHash);
          const stepStats = computeLineDiffStats(latestText, content);
          if (stepStats.addedLines + stepStats.removedLines < this.manualCoalesceLines) {
            coalesced = true;
            prevForDiff = entries.length >= 2 ? entries[entries.length - 2] : undefined;
          }
        }
      }

      const prevText = prevForDiff ? await this.readObject(workdir, prevForDiff.contentHash) : undefined;
      const stats = computeLineDiffStats(prevText, content);
      const cleanLabel = options.label?.trim().slice(0, 120) || undefined;

      const entry: SnapshotEntry = {
        id: coalesced && latest ? latest.id : shortId("snap"),
        file: rel,
        contentHash: hash,
        bytes,
        lines: countLines(content),
        addedLines: stats.addedLines,
        removedLines: stats.removedLines,
        reason: options.reason,
        createdAt: nowIso,
        ...(options.pinned || options.reason === "milestone" ? { pinned: true } : {}),
        ...(cleanLabel ? { label: cleanLabel } : {}),
        ...(options.groupId ? { groupId: options.groupId } : {}),
      };

      if (coalesced && latest) {
        entries[entries.length - 1] = entry;
        await this.writeCompactDocLog(workdir, rel, entries);
        return entry;
      }

      entries.push(entry);
      const pruned = this.applyRetention(entries);
      if (pruned.removedCount > 0) {
        await this.writeCompactDocLog(workdir, rel, pruned.kept);
        void this.gcUnreferencedObjects(workdir).catch(() => {});
      } else {
        await this.appendDocRecord(workdir, rel, { kind: "snapshot", entry });
      }
      return entry;
      }),
    );
  }

  /** Keep all pinned snapshots forever + newest `maxAutoSnapshots` unpinned snapshots. */
  private applyRetention(entries: SnapshotEntry[]): { kept: SnapshotEntry[]; removedCount: number } {
    const unpinnedIds = entries.filter((e) => !e.pinned).map((e) => e.id);
    if (unpinnedIds.length <= this.maxAutoSnapshots) {
      return { kept: entries, removedCount: 0 };
    }
    const dropSet = new Set(unpinnedIds.slice(0, unpinnedIds.length - this.maxAutoSnapshots));
    const kept = entries.filter((e) => !dropSet.has(e.id));
    return { kept, removedCount: dropSet.size };
  }

  /** List snapshots newest-first. */
  async list(workdir: string, relFile: string, options: HistoryListOptions = {}): Promise<SnapshotEntry[]> {
    const entries = await this.readDocEntries(workdir, toPosix(relFile));
    let filtered = options.milestonesOnly ? entries.filter((e) => e.pinned === true) : entries;
    filtered = [...filtered].reverse();
    if (options.limit !== undefined && options.limit > 0) {
      filtered = filtered.slice(0, options.limit);
    }
    return filtered;
  }

  async latest(workdir: string, relFile: string): Promise<SnapshotEntry | undefined> {
    const entries = await this.readDocEntries(workdir, toPosix(relFile));
    return entries[entries.length - 1];
  }

  async get(workdir: string, relFile: string, snapshotId: string): Promise<{ entry: SnapshotEntry; content: string } | undefined> {
    const entries = await this.readDocEntries(workdir, toPosix(relFile));
    const entry = entries.find((e) => e.id === snapshotId);
    if (!entry) return undefined;
    const content = await this.readObject(workdir, entry.contentHash);
    if (content === undefined) return undefined;
    return { entry, content };
  }

  /** Toggle pin or edit label via an append-only patch record. */
  async update(
    workdir: string,
    relFile: string,
    snapshotId: string,
    patch: { pinned?: boolean; label?: string | null },
  ): Promise<SnapshotEntry | undefined> {
    const rel = toPosix(relFile);
    const logAbs = this.docLogPath(workdir, rel);
    if (!(await isWithinRealDir(workdir, logAbs))) {
      throw new Error("history index escapes workdir through a symlink");
    }
    await mkdir(dirname(logAbs), { recursive: true });
    if (!(await isWithinRealDir(workdir, logAbs))) {
      throw new Error("history index escapes workdir through a symlink");
    }
    return serialize(`history::${workdir}::${rel}`, () =>
      withFileLock(logAbs, async () => {
      const entries = await this.readDocEntries(workdir, rel);
      const idx = entries.findIndex((e) => e.id === snapshotId);
      if (idx === -1) return undefined;
      const current = entries[idx]!;
      const next: SnapshotEntry = { ...current };
      if (typeof patch.pinned === "boolean") {
        if (patch.pinned) next.pinned = true;
        else delete next.pinned;
      }
      if (patch.label === null) {
        delete next.label;
      } else if (typeof patch.label === "string") {
        const clean = patch.label.trim().slice(0, 120);
        if (clean) next.label = clean;
        else delete next.label;
      }
      await this.appendDocRecord(workdir, rel, {
        kind: "patch",
        id: snapshotId,
        ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
        ...(patch.label !== undefined ? { label: patch.label } : {}),
      });
      return next;
      }),
    );
  }

  async recordMilestoneGroup(workdir: string, group: MilestoneGroup): Promise<void> {
    const abs = this.milestonesPath(workdir);
    if (!(await isWithinRealDir(workdir, abs))) {
      throw new Error("history milestones escapes workdir through a symlink");
    }
    await mkdir(dirname(abs), { recursive: true });
    await appendFile(abs, `${JSON.stringify(group)}\n`, "utf8");
  }

  async getMilestoneGroup(workdir: string, groupId: string): Promise<MilestoneGroup | undefined> {
    let raw: string;
    try {
      raw = await readFile(this.milestonesPath(workdir), "utf8");
    } catch {
      return undefined;
    }
    let found: MilestoneGroup | undefined;
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = MilestoneGroupSchema.safeParse(JSON.parse(trimmed));
        if (parsed.success && parsed.data.groupId === groupId) found = parsed.data;
      } catch {
        // skip corrupted line
      }
    }
    return found;
  }

  /** Conservative GC: abort immediately if ANY doc log is unreadable; verify realpath before rm. */
  async gcUnreferencedObjects(workdir: string, nowMs = Date.now()): Promise<number> {
    const root = historyRoot(workdir);
    if (!(await isWithinRealDir(workdir, root))) return 0;
    const docsDir = join(root, "docs");
    const objectsDir = join(root, "objects");
    const referenced = new Set<string>();

    try {
      const docLogs = await readdir(docsDir);
      for (const name of docLogs) {
        if (!name.endsWith(".jsonl")) continue;
        const logAbs = join(docsDir, name);
        if (!(await isWithinRealDir(root, logAbs))) return 0;
        let raw: string;
        try {
          raw = await readFile(logAbs, "utf8");
        } catch {
          // Conservative: if any index is temporarily unreadable (e.g. cloud sync lock), skip GC completely!
          return 0;
        }
        for (const line of raw.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const rec = JSON.parse(trimmed) as Record<string, unknown>;
            if (rec.kind === "snapshot" && rec.entry && typeof (rec.entry as Record<string, unknown>).contentHash === "string") {
              referenced.add((rec.entry as Record<string, unknown>).contentHash as string);
            }
          } catch {
            // ignore corrupted line
          }
        }
      }
    } catch {
      return 0;
    }

    let removed = 0;
    try {
      const buckets = await readdir(objectsDir, { withFileTypes: true });
      for (const bucket of buckets) {
        if (!bucket.isDirectory()) continue;
        const bucketDir = join(objectsDir, bucket.name);
        if (!(await isWithinRealDir(objectsDir, bucketDir))) continue;
        const files = await readdir(bucketDir);
        for (const file of files) {
          if (!file.endsWith(".gz")) continue;
          const hash = file.slice(0, -3);
          if (referenced.has(hash)) continue;
          const abs = join(bucketDir, file);
          if (!(await isWithinRealDir(objectsDir, abs))) continue;
          try {
            const st = await stat(abs);
            if (nowMs - st.mtimeMs >= this.gcGraceMs) {
              await rm(abs, { force: true });
              removed++;
            }
          } catch {
            // ignore
          }
        }
      }
    } catch {
      return removed;
    }
    return removed;
  }
}
