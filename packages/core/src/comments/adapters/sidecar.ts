/**
 * SidecarJsonAdapter — the default driver. Threads live in
 * `<workdir>/.ds-comments/<relative-file>.json`; the document bytes are never touched.
 * Writes are atomic (tmp + rename).
 */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type SidecarFile,
  SidecarFileSchema,
  type CommentSaveResult,
  type CommentStorageAdapter,
  type CommentThread,
  type Mark,
  SIDECAR_DIR,
} from "../schema.js";
import { toPosix } from "../../paths.js";

export class SidecarJsonAdapter implements CommentStorageAdapter {
  readonly mode = "sidecar" as const;

  constructor(private readonly root: string) {}

  /** Sidecar path for a workspace-relative document path. */
  pathFor(relFile: string): string {
    return join(this.root, SIDECAR_DIR, `${toPosix(relFile)}.json`);
  }

  async exists(relFile: string): Promise<boolean> {
    try {
      await readFile(this.pathFor(relFile), "utf8");
      return true;
    } catch {
      return false;
    }
  }

  async load(relFile: string, _docText: string): Promise<CommentThread[]> {
    let raw: string;
    try {
      raw = await readFile(this.pathFor(relFile), "utf8");
    } catch {
      return [];
    }
    return this.parse(raw);
  }

  /** Parse a sidecar file body; malformed content yields no threads rather than throwing. */
  parse(raw: string): CommentThread[] {
    try {
      const parsed = SidecarFileSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data.threads : [];
    } catch {
      return [];
    }
  }

  /** Raw sidecar body (threads + marks) or undefined when there is no file / it is malformed. */
  async read(relFile: string): Promise<SidecarFile | undefined> {
    let raw: string;
    try {
      raw = await readFile(this.pathFor(relFile), "utf8");
    } catch {
      return undefined;
    }
    try {
      const parsed = SidecarFileSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  /** Marks of a document; never embedded in the document body, whatever the storage mode. */
  async loadMarks(relFile: string): Promise<Mark[]> {
    return (await this.read(relFile))?.marks ?? [];
  }

  /** Write the marks of a document, keeping its threads as they are. Returns serialized JSON body. */
  async saveMarks(relFile: string, marks: Mark[], onBeforeWrite?: (body: string) => void): Promise<string> {
    const existing = await this.read(relFile);
    return this.write(relFile, existing?.threads ?? [], marks, onBeforeWrite);
  }

  /**
   * Save threads. `marks` omitted keeps the marks already in the file, so a thread-only
   * caller can never drop them.
   */
  async save(relFile: string, _docText: string, threads: CommentThread[], marks?: Mark[], onBeforeWrite?: (body: string) => void): Promise<CommentSaveResult> {
    const kept = marks ?? (await this.loadMarks(relFile));
    await this.write(relFile, threads, kept, onBeforeWrite);
    return {};
  }

  private async write(relFile: string, threads: CommentThread[], marks: Mark[], onBeforeWrite?: (body: string) => void): Promise<string> {
    const target = this.pathFor(relFile);
    const file: SidecarFile = { version: 1, file: toPosix(relFile), threads, ...(marks.length > 0 ? { marks } : {}) };
    const body = `${JSON.stringify(file, null, 2)}\n`;
    onBeforeWrite?.(body);
    await mkdir(dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    await writeFile(tmp, body, "utf8");
    await rename(tmp, target);
    return body;
  }

  async remove(relFile: string): Promise<boolean> {
    try {
      await rm(this.pathFor(relFile), { force: false });
      return true;
    } catch {
      return false;
    }
  }

  /** Explicit storage-mode choice for a document without any threads yet. */
  modeMarkerPath(relFile: string): string {
    return `${this.pathFor(relFile)}.mode`;
  }

  async readModeMarker(relFile: string): Promise<"inline" | undefined> {
    try {
      return (await readFile(this.modeMarkerPath(relFile), "utf8")).trim() === "inline" ? "inline" : undefined;
    } catch {
      return undefined;
    }
  }

  async writeModeMarker(relFile: string): Promise<void> {
    const target = this.modeMarkerPath(relFile);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, "inline\n", "utf8");
  }

  async removeModeMarker(relFile: string): Promise<void> {
    await rm(this.modeMarkerPath(relFile), { force: true });
  }
}
