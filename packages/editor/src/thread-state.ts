/**
 * Pure state helpers for partitioning comment threads into the three human-facing buckets:
 *  - `pending`   — open threads waiting on human/AI work (or where the human followed up after AI);
 *  - `aiHandled` — open threads whose latest reply is from an AI agent (collapsed calmly until archived);
 *  - `archived`  — resolved threads (hidden from document highlights & main rail, recoverable from Archive).
 *
 * Also includes wheel-delta normalization for synchronized anchored-rail scrolling.
 */
import type { CommentThread } from "./types.js";

export function isAgentHandledThread(thread: CommentThread): boolean {
  if (thread.status !== "open" || thread.messages.length === 0) return false;
  return thread.messages[thread.messages.length - 1]?.role === "agent";
}

export function sortThreadsForDisplay(threads: readonly CommentThread[]): CommentThread[] {
  return [...threads].sort((a, b) => {
    const rank = (t: CommentThread) => (t.orphaned ? 2 : t.scope === "file" ? 1 : 0);
    const dr = rank(a) - rank(b);
    if (dr !== 0) return dr;
    return (a.resolvedRange?.from ?? Number.MAX_SAFE_INTEGER) - (b.resolvedRange?.from ?? Number.MAX_SAFE_INTEGER);
  });
}

export interface PartitionedThreads {
  ordered: CommentThread[];
  /** Active open threads that have NOT yet been replied to by AI (or where the human replied last). */
  pending: CommentThread[];
  /** Open threads whose latest message is from an AI agent. */
  aiHandled: CommentThread[];
  /** Resolved threads — archived out of the main rail and document highlights. */
  archived: CommentThread[];
  /** Genuine orphan warnings: only `pending` threads whose anchor could not be located. */
  pendingOrphans: CommentThread[];
}

export function partitionThreads(threads: readonly CommentThread[]): PartitionedThreads {
  const ordered = sortThreadsForDisplay(threads);
  const pending: CommentThread[] = [];
  const aiHandled: CommentThread[] = [];
  const archived: CommentThread[] = [];
  for (const thread of ordered) {
    if (thread.status === "resolved") archived.push(thread);
    else if (isAgentHandledThread(thread)) aiHandled.push(thread);
    else pending.push(thread);
  }
  const pendingOrphans = pending.filter((t) => t.orphaned);
  return { ordered, pending, aiHandled, archived, pendingOrphans };
}

/**
 * Threads that should render inline highlights in the document editor / read-only preview:
 *  - `pending` open threads are always highlighted;
 *  - `aiHandled` threads are quietly hidden unless `showAiHandled` is open or the thread is `activeId`;
 *  - `archived` (resolved) threads are hidden unless explicitly focused (`activeId`) from the Archive view.
 */
export function visibleEditorThreads(
  threads: readonly CommentThread[],
  options: { activeId: string | null; showAiHandled?: boolean },
): CommentThread[] {
  const { activeId, showAiHandled = false } = options;
  return threads.filter((thread) => {
    if (thread.id === activeId) return true;
    if (thread.status === "resolved") return false;
    if (isAgentHandledThread(thread)) return showAiHandled;
    return true;
  });
}

/**
 * Threads from the previous round that should be auto-archived when finishing an external
 * diff review or starting a new round of comments:
 *  - open threads already replied to by AI (`aiHandled`),
 *  - open threads whose quoted text was rewritten (`orphaned`), or
 *  - open threads already handed off to AI in an earlier `compose` (`sentIds`).
 */
export function previousRoundThreadIds(
  threads: readonly CommentThread[],
  sentIds: ReadonlySet<string> = new Set(),
): string[] {
  return threads
    .filter((t) => t.status === "open" && (isAgentHandledThread(t) || t.orphaned || sentIds.has(t.id)))
    .map((t) => t.id);
}

/** Convert a WheelEvent deltaY into CSS pixels across pixel / line / page modes. */
export function normalizeWheelDeltaY(deltaY: number, deltaMode: number, pageHeight: number): number {
  if (deltaMode === 1) return deltaY * 16;
  if (deltaMode === 2) return deltaY * Math.max(120, pageHeight);
  return deltaY;
}
