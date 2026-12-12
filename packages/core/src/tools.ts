/**
 * The flat-schema atomic comment tools (four comment tools + `marks_list`). One definition feeds both the DSH
 * `ctx.tools` registry and the stdio MCP `tools/list`, so the two surfaces can never drift.
 * JSON Schema here is strictly flat: no `$ref` / `anyOf` / `oneOf` (asserted at build time).
 */
import { z } from "zod";
import type { CommentService } from "./comments/service.js";
import { MARK_MEANINGS, isActionableMarkKind } from "./comments/schema.js";

export interface DocTool {
  name: string;
  description: string;
  /** Flat JSON Schema (type: object) for the arguments. */
  parameters: Record<string, unknown>;
  /** Flat JSON Schema for the canonical return value. */
  outputSchema: Record<string, unknown>;
  execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
}

export class ToolInputError extends Error {
  readonly code = "DOC_STUDIO_TOOL_INPUT";
}

export const FORBIDDEN_SCHEMA_KEYS = ["$ref", "anyOf", "oneOf"];

/** Throw when a schema contains a forbidden combinator or reference anywhere. */
export function assertFlatSchema(schema: unknown, path = "$"): void {
  if (Array.isArray(schema)) {
    schema.forEach((item, i) => assertFlatSchema(item, `${path}[${i}]`));
    return;
  }
  if (schema === null || typeof schema !== "object") return;
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (FORBIDDEN_SCHEMA_KEYS.includes(key)) throw new Error(`${path} uses forbidden keyword "${key}"`);
    assertFlatSchema(value, `${path}.${key}`);
  }
}

const str = (description: string) => ({ type: "string", description });
const optStr = (description: string) => ({ type: "string", description });
const optBool = (description: string) => ({ type: "boolean", description });
const optInt = (description: string) => ({ type: "integer", description });
const optEnum = (values: string[], description: string) => ({ type: "string", enum: values, description });

const workdir = () => optStr("Absolute workspace directory. Omit to use the current session workspace.");
const author = () => optStr("Author label recorded on the message, e.g. 'codex' or 'claude-code'. Defaults to 'agent'.");

function object(properties: Record<string, unknown>, required: string[], description: string) {
  return { type: "object", description, properties, required, additionalProperties: false };
}

function parse<T extends z.ZodType>(schema: T, args: unknown): z.infer<T> {
  const parsed = schema.safeParse(args);
  if (!parsed.success) {
    throw new ToolInputError(`invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  return parsed.data;
}

const ListArgs = z.object({
  workdir: z.string().optional(),
  file: z.string().optional(),
  status: z.enum(["open", "resolved", "all"]).default("open"),
  includeContext: z.boolean().default(false),
});
const ReplyArgs = z.object({
  workdir: z.string().optional(),
  file: z.string().min(1),
  threadId: z.string().min(1),
  body: z.string().min(1),
  author: z.string().optional(),
});
const ResolveArgs = z.object({
  workdir: z.string().optional(),
  file: z.string().min(1),
  threadId: z.string().min(1),
  status: z.enum(["resolved", "open"]).default("resolved"),
  resolutionNote: z.string().optional(),
});
const AddArgs = z.object({
  workdir: z.string().optional(),
  file: z.string().min(1),
  scope: z.enum(["selection", "file"]).default("selection"),
  quote: z.string().optional(),
  hintLine: z.number().int().positive().optional(),
  body: z.string().min(1),
  author: z.string().optional(),
  role: z.enum(["human", "agent"]).default("agent"),
});
const HistoryListArgs = z.object({
  workdir: z.string().optional(),
  file: z.string().min(1),
  limit: z.number().int().positive().max(200).default(30),
  milestonesOnly: z.boolean().default(false),
});
const HistoryReadArgs = z.object({
  workdir: z.string().optional(),
  file: z.string().min(1),
  snapshotId: z.string().min(1),
  diffWithCurrent: z.boolean().default(true),
});
const HistoryEditPairsArgs = z.object({
  workdir: z.string().optional(),
  file: z.string().optional(),
  limit: z.number().int().positive().max(100).default(30),
  sinceDays: z.number().int().positive().max(365).default(30),
});

const threadOutput = object(
  {
    thread: { type: "object", description: "The affected thread with its latest resolvedRange, orphaned and messages." },
    storageMode: optEnum(["sidecar", "inline"], "Storage driver in force for the file."),
    updatedDocText: optStr("Present only when the inline driver rewrote the document; write it back to the file before further edits."),
  },
  ["thread", "storageMode"],
  "Mutation receipt.",
);

const listOutput = object(
  {
    files: {
      type: "array",
      description: "Threads grouped by file.",
      items: object(
        {
          file: str("Workspace-relative path."),
          storageMode: optEnum(["sidecar", "inline"], "Storage driver in force."),
          threads: {
            type: "array",
            items: {
              type: "object",
              properties: {
                threadId: str("Stable thread id."),
                status: optEnum(["open", "resolved"], "Thread status."),
                orphaned: { type: "boolean", description: "True when the anchor could not be re-resolved; ask the human instead of guessing." },
                currentStartLine: optInt("1-based start line of the anchor in the current text."),
                currentEndLine: optInt("1-based end line of the anchor in the current text."),
                exact: str("Original quoted text (anchor.exact)."),
                messages: { type: "array", items: { type: "object", properties: { author: str("Author label."), role: optEnum(["human", "agent"], "Role."), body: str("Message body.") } } },
                context: optStr("±2 lines around the anchor, when includeContext was requested."),
              },
            },
          },
        },
        ["file", "threads"],
        "Threads of one file.",
      ),
    },
    total: optInt("Number of threads returned."),
  },
  ["files", "total"],
  "Thread listing.",
);

function threadView(thread: Record<string, unknown>, includeContext: boolean) {
  const messages = Array.isArray(thread.messages) ? thread.messages : [];
  const anchor = (thread.anchor ?? {}) as Record<string, unknown>;
  return {
    threadId: thread.id,
    status: thread.status,
    scope: thread.scope,
    orphaned: thread.orphaned === true,
    currentStartLine: (thread.resolvedRange as Record<string, unknown> | undefined)?.startLine,
    currentEndLine: (thread.resolvedRange as Record<string, unknown> | undefined)?.endLine,
    exact: anchor.exact ?? null,
    messages: messages.map((m) => {
      const message = m as Record<string, unknown>;
      return { author: message.author, role: message.role, body: message.body, createdAt: message.createdAt };
    }),
    ...(includeContext && typeof thread.context === "string" ? { context: thread.context } : {}),
  };
}

const MarksArgs = z.object({
  workdir: z.string().optional(),
  file: z.string().optional(),
});

const marksOutput = object(
  {
    files: {
      type: "array",
      description: "Marks grouped by file.",
      items: object(
        {
          file: str("Workspace-relative path."),
          marks: {
            type: "array",
            items: object(
              {
                id: str("Stable mark id."),
                kind: optEnum(["keep", "like", "note", "ai_tone", "rewrite"], "Actionable: ai_tone = overly AI-sounding, rewrite = poorly written. Reference: keep = verbatim, like = preferred style, note = detail to keep accurate."),
                actionable: { type: "boolean", description: "True for rewrite targets (ai_tone, rewrite); false for reference signals (keep, like, note)." },
                meaning: str("What the kind asks of you."),
                orphaned: { type: "boolean", description: "True when the marked text could not be found again; ask the human instead of guessing." },
                currentStartLine: optInt("1-based start line in the current text."),
                currentEndLine: optInt("1-based end line in the current text."),
                exact: str("The most recently confirmed quote."),
                originalQuote: optStr("The first quote, when the human has since reattached the mark."),
                note: optStr("The human's reason, when given."),
              },
              ["id", "kind", "actionable", "meaning", "orphaned", "exact"],
              "One highlighter mark.",
            ),
          },
        },
        ["file", "marks"],
        "Marks of one file.",
      ),
    },
    total: optInt("Number of marks returned."),
  },
  ["files", "total"],
  "Mark listing.",
);

export function createCommentTools(service: CommentService): DocTool[] {
  return [
    {
      name: "comments_list",
      description:
        "List review comment threads on Markdown (.md) or LaTeX (.tex) documents, re-anchored to the current text with currentStartLine/currentEndLine. Call this first before acting on review comments.",
      parameters: object(
        {
          file: optStr("Workspace-relative path of one document; omit to scan every document that has comments."),
          status: optEnum(["open", "resolved", "all"], "Filter by status. Default 'open'."),
          includeContext: optBool("Include ±2 lines of current context around each anchor. Default false."),
          workdir: workdir(),
        },
        [],
        "List comment threads.",
      ),
      outputSchema: listOutput,
      async execute(args) {
        const a = parse(ListArgs, args);
        const grouped = await service.groupedThreads(a.workdir, a.file, a.status, a.includeContext);
        return {
          files: grouped.files.map((group) => ({
            file: group.file,
            threads: group.threads.map((t) => threadView(t as unknown as Record<string, unknown>, a.includeContext)),
          })),
          total: grouped.total,
        };
      },
    },
    {
      name: "marks_list",
      description:
        "List the human's highlighter marks on a document (or every marked document) before you rewrite, summarise or translate it. Actionable marks (`ai_tone` = sounds overly AI-generated, `rewrite` = poorly written/awkward) are passages the human wants rewritten. Reference marks (`keep` = stay verbatim, `like` = match this preferred voice, `note` = keep accurate) are guardrails/positive examples.",
      parameters: object(
        {
          file: optStr("Workspace-relative path of one document; omit to scan every marked document."),
          workdir: workdir(),
        },
        [],
        "List highlighter marks.",
      ),
      outputSchema: marksOutput,
      async execute(args) {
        const a = parse(MarksArgs, args);
        const grouped = await service.groupedMarks(a.workdir, a.file);
        return {
          files: grouped.files.map((group) => ({
            file: group.file,
            marks: group.marks.map((m) => ({
              id: m.id,
              kind: m.kind,
              actionable: isActionableMarkKind(m.kind),
              meaning: MARK_MEANINGS[m.kind],
              orphaned: m.orphaned === true,
              ...(m.currentStartLine !== undefined ? { currentStartLine: m.currentStartLine } : {}),
              ...(m.currentEndLine !== undefined ? { currentEndLine: m.currentEndLine } : {}),
              exact: m.anchor.exact,
              ...(m.originalQuote ? { originalQuote: m.originalQuote } : {}),
              ...(m.note ? { note: m.note } : {}),
            })),
          })),
          total: grouped.total,
        };
      },
    },
    {
      name: "comments_reply",
      description:
        "Append a reply to a comment thread (role 'agent'). The thread is kept/renamed 'open' for the human to review. Use it to report what you changed or to ask the human a question.",
      parameters: object(
        { file: str("Workspace-relative document path."), threadId: str("Thread id from comments_list."), body: str("Reply text."), author: author(), workdir: workdir() },
        ["file", "threadId", "body"],
        "Reply to a thread.",
      ),
      outputSchema: threadOutput,
      async execute(args) {
        const a = parse(ReplyArgs, args);
        const result = await service.replyThread({ ...a, role: "agent" });
        return {
          thread: threadView(result.thread as unknown as Record<string, unknown>, false),
          storageMode: (await service.loadDoc(a.workdir, a.file)).storageMode,
          ...(result.updatedDocText ? { updatedDocText: result.updatedDocText } : {}),
        };
      },
    },
    {
      name: "comments_resolve",
      description:
        "Mark a thread resolved (or reopen it). Only call this when the human explicitly asked you to resolve it; by default leave threads open for the human to verify in the review panel.",
      parameters: object(
        {
          file: str("Workspace-relative document path."),
          threadId: str("Thread id from comments_list."),
          status: optEnum(["resolved", "open"], "Target status. Default 'resolved'."),
          resolutionNote: optStr("Optional note appended to the thread."),
          workdir: workdir(),
        },
        ["file", "threadId"],
        "Resolve or reopen a thread.",
      ),
      outputSchema: threadOutput,
      async execute(args) {
        const a = parse(ResolveArgs, args);
        const result = await service.resolveThread(a);
        return {
          thread: threadView(result.thread as unknown as Record<string, unknown>, false),
          storageMode: (await service.loadDoc(a.workdir, a.file)).storageMode,
          ...(result.updatedDocText ? { updatedDocText: result.updatedDocText } : {}),
        };
      },
    },
    {
      name: "comments_add",
      description:
        "Add a review comment on a document. For a selection, pass the verbatim `quote` (and optionally hintLine); the server extracts prefix/suffix context into a resilient anchor. scope 'file' comments the whole document.",
      parameters: object(
        {
          file: str("Workspace-relative document path."),
          scope: optEnum(["selection", "file"], "'selection' (default) anchors to a quote; 'file' comments the whole document."),
          quote: optStr("Verbatim text to anchor (required for scope 'selection')."),
          hintLine: optInt("1-based line number hint to disambiguate repeated quotes."),
          body: str("Comment text."),
          author: author(),
          workdir: workdir(),
        },
        ["file", "body"],
        "Add a comment thread.",
      ),
      outputSchema: threadOutput,
      async execute(args) {
        const a = parse(AddArgs, args);
        const result = await service.addThread({ ...a });
        return {
          thread: threadView(result.thread as unknown as Record<string, unknown>, false),
          storageMode: (await service.loadDoc(a.workdir, a.file)).storageMode,
          ...(result.updatedDocText ? { updatedDocText: result.updatedDocText } : {}),
        };
      },
    },
    {
      name: "doc_history_list",
      description:
        "Read-only: list saved local version snapshots and milestones of a document (newest first), including timestamp, reason, added/removed line counts, and milestone labels.",
      parameters: object(
        {
          file: str("Workspace-relative document path."),
          limit: optInt("Maximum snapshots to return (default 30, max 200)."),
          milestonesOnly: optBool("If true, return only pinned milestones."),
          workdir: workdir(),
        },
        ["file"],
        "List version history snapshots of a document.",
      ),
      outputSchema: object(
        {
          file: str("Workspace-relative document path."),
          snapshots: {
            type: "array",
            description: "Snapshots newest-first.",
            items: object(
              {
                id: str("Snapshot id."),
                reason: str("Capture reason (initial, pre_external, external, sync_resolved, ai_edit, manual, pre_restore, milestone)."),
                createdAt: str("ISO-8601 timestamp."),
                lines: optInt("Line count of the snapshot."),
                addedLines: optInt("Lines added compared to previous snapshot."),
                removedLines: optInt("Lines removed compared to previous snapshot."),
                pinned: optBool("True if pinned as a permanent milestone."),
                label: optStr("Optional milestone label."),
                groupId: optStr("Optional project-level milestone group id."),
              },
              ["id", "reason", "createdAt"],
              "Snapshot summary.",
            ),
          },
        },
        ["file", "snapshots"],
        "Version history listing.",
      ),
      async execute(args) {
        const a = parse(HistoryListArgs, args);
        if (!service.history) return { file: a.file, snapshots: [] };
        const res = await service.history.listSnapshots(a.workdir, a.file, {
          limit: a.limit,
          milestonesOnly: a.milestonesOnly,
        });
        return {
          file: res.file,
          snapshots: res.snapshots.map((s) => ({
            id: s.id,
            reason: s.reason,
            createdAt: s.createdAt,
            lines: s.lines,
            addedLines: s.addedLines,
            removedLines: s.removedLines,
            ...(s.pinned ? { pinned: true } : {}),
            ...(s.label ? { label: s.label } : {}),
            ...(s.groupId ? { groupId: s.groupId } : {}),
          })),
        };
      },
    },
    {
      name: "doc_history_read",
      description:
        "Read-only: inspect a historical snapshot by id and optionally get a unified diff against the current document on disk. Never modifies the file.",
      parameters: object(
        {
          file: str("Workspace-relative document path."),
          snapshotId: str("Snapshot id from doc_history_list."),
          diffWithCurrent: optBool("Include unified diff from the snapshot to the current file on disk (default true)."),
          workdir: workdir(),
        },
        ["file", "snapshotId"],
        "Read a historical snapshot.",
      ),
      outputSchema: object(
        {
          file: str("Workspace-relative document path."),
          snapshotId: str("Snapshot id."),
          reason: str("Capture reason."),
          createdAt: str("ISO-8601 timestamp."),
          label: optStr("Optional milestone label."),
          content: str("Full text of the historical snapshot."),
          unifiedDiff: optStr("Unified diff from snapshot to current disk content."),
        },
        ["file", "snapshotId", "reason", "createdAt", "content"],
        "Historical snapshot detail.",
      ),
      async execute(args) {
        const a = parse(HistoryReadArgs, args);
        if (!service.history) throw new ToolInputError("history service is disabled");
        const snap = await service.history.getSnapshot(a.workdir, a.file, a.snapshotId, {
          diffWithCurrent: a.diffWithCurrent,
        });
        return {
          file: snap.entry.file,
          snapshotId: snap.entry.id,
          reason: snap.entry.reason,
          createdAt: snap.entry.createdAt,
          ...(snap.entry.label ? { label: snap.entry.label } : {}),
          content: snap.content,
          ...(snap.unifiedDiff !== undefined ? { unifiedDiff: snap.unifiedDiff } : {}),
        };
      },
    },
    {
      name: "doc_history_edit_pairs",
      description:
        "Read-only: extract high-signal (beforeAi -> afterHuman) rewrite pairs from local version history across one document or the entire workspace, filtering out whitespace and trivial punctuation noise. Use this to distill the human's personal writing style preferences and anti-AI-tone rules.",
      parameters: object(
        {
          file: optStr("Optional workspace-relative document path. Omit to scan all documents with history in the workspace."),
          limit: optInt("Maximum rewrite pairs to return (default 30, max 100)."),
          sinceDays: optInt("Only include rewrites within the last N days (default 30)."),
          workdir: workdir(),
        },
        [],
        "Extract AI-to-human rewrite pairs for style distillation.",
      ),
      outputSchema: object(
        {
          total: optInt("Number of rewrite pairs returned."),
          pairs: {
            type: "array",
            description: "High-signal rewrite hunks, newest first.",
            items: object(
              {
                file: str("Workspace-relative document path."),
                fileKind: optEnum(["md", "tex"], "Document format."),
                fromSnapshotId: str("AI/external snapshot id before human rewrite."),
                toSnapshotId: str("Human-edited snapshot id after rewrite."),
                createdAt: str("ISO-8601 timestamp of the human rewrite."),
                startLine: optInt("Approximate 1-based start line in the rewritten document."),
                beforeAi: str("Original AI/external wording that the human replaced."),
                afterHuman: str("Human's preferred rewritten wording."),
                contextBefore: optStr("Optional preceding line for context."),
                contextAfter: optStr("Optional following line for context."),
              },
              ["file", "fromSnapshotId", "toSnapshotId", "createdAt", "beforeAi", "afterHuman"],
              "One AI-to-human rewrite pair.",
            ),
          },
        },
        ["total", "pairs"],
        "Extracted AI-to-human rewrite pairs.",
      ),
      async execute(args) {
        const a = parse(HistoryEditPairsArgs, args);
        if (!service.history) return { total: 0, pairs: [] };
        const res = await service.history.extractEditPairs({
          workdir: a.workdir,
          ...(a.file ? { file: a.file } : {}),
          limit: a.limit,
          sinceDays: a.sinceDays,
        });
        return {
          total: res.total,
          pairs: res.pairs.map((p) => ({
            file: p.file,
            fileKind: p.fileKind,
            fromSnapshotId: p.fromSnapshotId,
            toSnapshotId: p.toSnapshotId,
            createdAt: p.createdAt,
            startLine: p.startLine,
            beforeAi: p.beforeAi,
            afterHuman: p.afterHuman,
            ...(p.contextBefore ? { contextBefore: p.contextBefore } : {}),
            ...(p.contextAfter ? { contextAfter: p.contextAfter } : {}),
          })),
        };
      },
    },
  ];
}

/** Shape `ctx.tools.register()` accepts (verified in docs/STEP0-HOST-CONTRACT.md §3.1). */
export function toDshTool(tool: DocTool, options: { workdirOf?: (exec: { agent?: unknown }) => string | undefined } = {}) {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    output: {
      schema: tool.outputSchema,
      render(_args: unknown, value: unknown) {
        return [{ type: "text" as const, text: JSON.stringify(value, null, 2) }];
      },
    },
    async execute(args: unknown, exec: { signal: AbortSignal; agent?: unknown }) {
      const merged = { ...((args ?? {}) as Record<string, unknown>) };
      // Calls without an explicit workdir follow the calling Agent's working directory.
      if (merged.workdir === undefined) {
        const cwd = options.workdirOf?.(exec);
        if (cwd) merged.workdir = cwd;
      }
      return tool.execute(merged, exec.signal);
    },
  };
}

/** Read the working directory of the Agent a tool call runs for (verified upstream shape: `agent.cwd` / `agent.meta.cwd`). */
export function agentWorkdir(exec: { agent?: unknown }): string | undefined {
  const agent = exec.agent as { cwd?: unknown; meta?: { cwd?: unknown } } | undefined;
  const candidate = agent?.cwd ?? agent?.meta?.cwd;
  return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
}

/** Shape of a low-level MCP `tools/list` entry; `inputSchema` is the flat schema verbatim. */
export function toMcpTool(tool: DocTool) {
  return { name: tool.name, description: tool.description, inputSchema: tool.parameters };
}

export function validateTools(tools: DocTool[]): void {
  for (const tool of tools) {
    assertFlatSchema(tool.parameters, `${tool.name}.parameters`);
    assertFlatSchema(tool.outputSchema, `${tool.name}.outputSchema`);
  }
}
