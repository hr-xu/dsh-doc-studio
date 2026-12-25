/**
 * Right-hand comment rail — fixed, independently scrollable compact list.
 *
 *  - stays completely steady while the left document scrolls at native 120fps (zero per-frame
 *    JS layout chasing or momentum desync);
 *  - cards are collapsed to a single-line summary in document order by default; clicking a
 *    card expands it in place and scrolls the left document to that line, and clicking a
 *    highlight in the left document expands and scrolls to its card here;
 *  - resolved threads are archived immediately into the top-right collapsible「归档」drawer,
 *    where each item can be restored in one click;
 *  - AI-replied open threads collapse quietly into a calm「AI 已处理」bar until the next
 *    round or diff completion archives them automatically.
 */
import { useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import type { AnchorY } from "../extensions/comments.js";
import { readSuggestion, type ThreadSuggestion } from "../thread-suggestion.js";
import { buildPointer, type HumanEditPointerSummary } from "../pointer.js";
import { CommentDraftController, type PendingDraft } from "../comment-draft.js";
import { partitionThreads } from "../thread-state.js";
import { isActionableMarkKind, type CommentMessage, type CommentThread, type ComposerPointer, type Mark } from "../types.js";
import { DirectNoteEditor, getDirectEditableSoloMessage } from "./DirectNoteEditor.js";

export interface CommentRailProps {
  threads: CommentThread[];
  /** Highlighter marks, appended to the「与 AI 讨论」pointer as style/protect signals. */
  marks?: readonly Mark[];
  /** Retained optional for API compatibility (rail renders as a fixed steady list). */
  anchors?: ReadonlyMap<string, AnchorY>;
  activeId: string | null;
  /** Lines of the active thread, for the connector. */
  activeLines?: { from: number; to: number } | null;
  viewportHeight?: number;
  workdir: string;
  file: string;
  author: string;
  onSelect(id: string | null): void;
  onReply(threadId: string, body: string): Promise<void> | void;
  onResolve(threadId: string, status: "open" | "resolved", note?: string): Promise<void> | void;
  /** Batch archive / restore helper (falls back to sequential `onResolve` when omitted). */
  onBatchResolve?(threadIds: string[], status: "open" | "resolved"): Promise<void> | void;
  /** Whether the collapsed「AI 已处理」section is expanded (controlled by DocStudioView). */
  showAiHandled?: boolean;
  onShowAiHandledChange?(open: boolean): void;
  /** Controlled toggle for the top-right collapsible Archive view. */
  archiveOpen?: boolean;
  onArchiveOpenChange?(open: boolean): void;
  /** True while an external Diff review is active in the editor (keeps comment orphan notices quiet). */
  reviewActive?: boolean;
  /** Called with thread IDs handed off to AI via「与 AI 讨论」or「修改建议」. */
  onHandOff?(threadIds: string[]): void;
  /** Called when the user initiates a new comment/note for the next round. */
  onStartNewRound?(): void;
  /** Add a file-level note; return `false` to keep the draft open (the text is never lost). */
  onAddFileNote(body: string): Promise<boolean | void> | void;
  onCompose(pointer: ComposerPointer): void;
  /** Document revision handed to the AI (baselineHash) so it can check staleness. */
  revision?: string;
  /** Optional summary of direct human edits since the last AI turn (Track 2). */
  humanEdits?: HumanEditPointerSummary | null;
  /** 「生成修改建议」: the same threads, with intent `suggest`. */
  onSuggest?(pointer: ComposerPointer): void;
  onReviewSuggestion?(thread: CommentThread, edit: ThreadSuggestion): void;
  /** Edit / delete a message of the current user; delete a whole thread (returns the undo snapshot). */
  onEditMessage?(threadId: string, messageId: string, body: string): Promise<void>;
  /** Returns what was removed so it can be undone (the whole thread, or just the message). */
  onDeleteMessage?(threadId: string, messageId: string): Promise<{ thread: CommentThread } | { message: CommentMessage } | null>;
  onDeleteThread?(threadId: string): Promise<CommentThread | null>;
  onRestoreThread?(thread: CommentThread): Promise<void>;
  onRestoreMessage?(thread: CommentThread, message: CommentMessage): Promise<void>;
  /** New-comment draft being written (rendered as the focused draft card). */
  draft?: PendingDraft | null;
  draftY?: number | null;
  draftDraftText?: string;
  draftSubmitting?: boolean;
  draftError?: string | null;
  onDraftText?(text: string): void;
  onDraftComposingChange?(composing: boolean): void;
  onDraftSubmit?(): void;
  onDraftCancel?(): void;
  /** Wide-screen dock pin toggle (defaults to floating drawer on laptop screens). */
  pinned?: boolean;
  canPin?: boolean;
  onTogglePin?(): void;
  onClose?(): void;
  className?: string;
}

type UndoAction =
  | { kind: "delete"; thread: CommentThread; message?: CommentMessage; label: string }
  | { kind: "archive"; threadIds: string[]; label: string };

/** The focused "new comment" card: nothing is persisted until Enter with non-empty text. */
export function DraftCard(props: {
  draft: PendingDraft;
  text: string;
  submitting: boolean;
  error: string | null;
  cardRef?(element: HTMLDivElement | null): void;
  onText(text: string): void;
  onComposingChange?(composing: boolean): void;
  onSubmit(): void;
  onCancel(): void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const onComposingChangeRef = useRef(props.onComposingChange);
  onComposingChangeRef.current = props.onComposingChange;
  const [localText, setLocalText] = useState(props.text);

  useEffect(() => {
    return () => {
      composingRef.current = false;
      onComposingChangeRef.current?.(false);
    };
  }, []);

  // Sync only when a brand-new draft opens or the external text is explicitly reset
  useEffect(() => {
    setLocalText(props.text);
  }, [props.draft, props.text]);

  useEffect(() => {
    ref.current?.focus();
  }, [props.draft.range.from]);

  const flushAndSubmit = () => {
    const latest = ref.current?.value ?? localText;
    if (latest !== localText) setLocalText(latest);
    props.onText(latest);
    if (latest.trim().length === 0) return;
    props.onSubmit();
  };

  const isInsertion = props.draft.text.length === 0;
  const excerpt = props.draft.text.replace(/\s+/g, " ").slice(0, 120) + (props.draft.text.length > 120 ? "…" : "");
  return (
    <div className="ds-card ds-card-list ds-draft-card" ref={props.cardRef} role="form" aria-label="新批注">
      <div className="ds-card-head">
        <span className="ds-card-author">新批注</span>
        {isInsertion ? (
          <span className="ds-draft-excerpt ds-draft-insertion">第 {props.draft.range.startLine} 行 · 插入点</span>
        ) : (
          <span className="ds-draft-excerpt" title={props.draft.text}>
            “{excerpt}”
          </span>
        )}
      </div>
      <textarea
        ref={ref}
        className="ds-draft-input"
        value={localText}
        disabled={props.submitting}
        placeholder={isInsertion ? "写下要在此处补充的内容或批注…" : "写下你的批注…"}
        rows={3}
        onCompositionStart={() => {
          composingRef.current = true;
          props.onComposingChange?.(true);
        }}
        onCompositionEnd={(e) => {
          composingRef.current = false;
          props.onComposingChange?.(false);
          const next = e.currentTarget.value;
          setLocalText(next);
          props.onText(next);
        }}
        onChange={(e) => {
          const next = e.target.value;
          setLocalText(next);
          if (!composingRef.current) props.onText(next);
        }}
        onKeyDown={(e) => {
          if (composingRef.current || CommentDraftController.isComposing(e)) return;
          const action = CommentDraftController.keyAction(e, true);
          if (action === "submit") {
            e.preventDefault();
            flushAndSubmit();
          } else if (action === "cancel") {
            e.preventDefault();
            e.stopPropagation();
            props.onCancel();
          }
        }}
      />
      {props.error && <div className="ds-draft-error">{props.error}</div>}
      <div className="ds-draft-actions">
        <span className="ds-draft-hint">Enter 提交 · Shift+Enter 换行 · ⌘. 取消</span>
        <span className="ds-spacer" />
        <button type="button" className="ds-btn" onClick={props.onCancel} disabled={props.submitting}>
          取消
        </button>
        <button type="button" className="ds-btn ds-btn-primary" disabled={props.submitting || localText.trim().length === 0} onClick={flushAndSubmit}>
          {props.submitting ? "发送中…" : "发送"}
        </button>
      </div>
    </div>
  );
}

function fmtTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

const DRAFT_CARD_ID = "__new-comment";

function excerptOf(text: string, max = 100): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function isLongMessage(text: string): boolean {
  return text.length > 160 || text.split("\n").length > 5;
}

/** 「我」for the current user's own messages, otherwise the author / AI name. */
function speakerOf(m: CommentMessage, author: string): string {
  if (m.role === "human") return m.author === author ? "我" : m.author || "我";
  return m.author || "AI";
}

interface DraftRecord {
  text: string;
  rev: number;
  submitting: boolean;
}

/** Local-state composer for whole-document notes: isolates keystrokes while subscribing to parent `submitting` state across remounts. */
function FileNoteComposer(props: {
  draftKey: string;
  draftStore: MutableRefObject<Map<string, DraftRecord>>;
  submitting: boolean;
  onSubmittingChange(key: string, active: boolean): void;
  busy: boolean;
  onSubmit(body: string): Promise<boolean | void> | void;
  onCancel(): void;
}) {
  const [text, setText] = useState(() => props.draftStore.current.get(props.draftKey)?.text ?? "");
  const [error, setError] = useState<string | null>(null);
  const composingRef = useRef(false);
  const isBusy = props.submitting || props.busy;

  // Reload isolated draft if user switched files while panel stayed open.
  useEffect(() => {
    const rec = props.draftStore.current.get(props.draftKey);
    setText(rec?.text ?? "");
    setError(null);
  }, [props.draftKey, props.draftStore]);

  const updateText = (next: string) => {
    setText(next);
    const prev = props.draftStore.current.get(props.draftKey);
    const nextRev = (prev?.rev ?? 0) + 1;
    if (next) props.draftStore.current.set(props.draftKey, { text: next, rev: nextRev, submitting: prev?.submitting ?? false });
    else props.draftStore.current.delete(props.draftKey);
  };

  const submit = async () => {
    if (isBusy || props.draftStore.current.get(props.draftKey)?.submitting) return;
    const body = text.trim();
    if (!body) return;
    const prev = props.draftStore.current.get(props.draftKey);
    const submitRev = prev?.rev ?? 1;
    props.draftStore.current.set(props.draftKey, { text, rev: submitRev, submitting: true });
    props.onSubmittingChange(props.draftKey, true);
    setError(null);
    try {
      const result = await props.onSubmit(body);
      if (result === false) throw new Error("未能保存，请重试");
      const latest = props.draftStore.current.get(props.draftKey);
      if (!latest || latest.rev === submitRev) {
        props.draftStore.current.delete(props.draftKey);
        setText("");
        props.onCancel();
      } else {
        props.draftStore.current.set(props.draftKey, { ...latest, submitting: false });
      }
    } catch (e) {
      const latest = props.draftStore.current.get(props.draftKey);
      if (latest) props.draftStore.current.set(props.draftKey, { ...latest, submitting: false });
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      props.onSubmittingChange(props.draftKey, false);
    }
  };

  const cancel = () => {
    if (isBusy) return;
    props.draftStore.current.delete(props.draftKey);
    props.onCancel();
  };

  return (
    <div className="ds-card-compose ds-file-note" role="form" aria-label="整篇批注">
      <textarea
        autoFocus
        aria-label="整篇批注内容"
        value={text}
        disabled={isBusy}
        placeholder="对整篇文档的意见…"
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={(e) => {
          composingRef.current = false;
          updateText(e.currentTarget.value);
          setError(null);
        }}
        onChange={(e) => {
          updateText(e.target.value);
          if (error) setError(null);
        }}
        onKeyDown={(e) => {
          if (isBusy || composingRef.current || CommentDraftController.isComposing(e)) return;
          const action = CommentDraftController.keyAction(e, true);
          if (action === "submit" && text.trim()) {
            e.preventDefault();
            void submit();
          } else if (action === "cancel") {
            e.preventDefault();
            e.stopPropagation();
            cancel();
          }
        }}
      />
      {error && <div className="ds-draft-error" role="alert">{error}</div>}
      <div className="ds-draft-actions">
        <span className="ds-draft-hint">Enter 提交 · Shift+Enter 换行 · ⌘. 取消</span>
        <span className="ds-spacer" />
        <button type="button" className="ds-btn" disabled={isBusy} onClick={cancel}>
          取消
        </button>
        <button type="button" className="ds-btn ds-btn-primary" disabled={!text.trim() || isBusy} onClick={() => void submit()}>
          {isBusy ? "发送中…" : "发送"}
        </button>
      </div>
    </div>
  );
}

/** Local-state editor for editing an existing message in a multi-turn thread: reactive parent `submitting` state recovers cleanly after unmount+failure. */
function InlineMessageEditor(props: {
  draftKey: string;
  draftStore: MutableRefObject<Map<string, DraftRecord>>;
  submitting: boolean;
  onSubmittingChange(key: string, active: boolean): void;
  initialBody: string;
  onSave(body: string, submitRev: number): Promise<boolean>;
  onCancel(): void;
}) {
  const [body, setBody] = useState(() => props.draftStore.current.get(props.draftKey)?.text ?? props.initialBody);
  const composingRef = useRef(false);
  const saving = props.submitting;

  const updateBody = (next: string) => {
    setBody(next);
    const prev = props.draftStore.current.get(props.draftKey);
    props.draftStore.current.set(props.draftKey, { text: next, rev: (prev?.rev ?? 0) + 1, submitting: prev?.submitting ?? false });
  };

  const save = async () => {
    if (saving || props.draftStore.current.get(props.draftKey)?.submitting) return;
    const trimmed = body.trim();
    if (!trimmed) return;
    const prev = props.draftStore.current.get(props.draftKey);
    const submitRev = prev?.rev ?? 1;
    props.draftStore.current.set(props.draftKey, { text: body, rev: submitRev, submitting: true });
    props.onSubmittingChange(props.draftKey, true);
    try {
      const ok = await props.onSave(trimmed, submitRev);
      const latest = props.draftStore.current.get(props.draftKey);
      if (ok && (!latest || latest.rev === submitRev)) {
        props.draftStore.current.delete(props.draftKey);
      } else if (latest) {
        props.draftStore.current.set(props.draftKey, { ...latest, submitting: false });
      }
    } finally {
      props.onSubmittingChange(props.draftKey, false);
    }
  };

  const cancel = () => {
    if (saving || props.draftStore.current.get(props.draftKey)?.submitting) return;
    props.draftStore.current.delete(props.draftKey);
    props.onCancel();
  };

  return (
    <div className="ds-card-compose">
      <textarea
        autoFocus
        value={body}
        disabled={saving}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={(e) => {
          composingRef.current = false;
          updateBody(e.currentTarget.value);
        }}
        onChange={(e) => updateBody(e.target.value)}
        onKeyDown={(e) => {
          if (saving || composingRef.current || CommentDraftController.isComposing(e)) return;
          const action = CommentDraftController.keyAction(e, true);
          if (action === "submit") {
            e.preventDefault();
            void save();
          } else if (action === "cancel") {
            e.preventDefault();
            e.stopPropagation();
            cancel();
          }
        }}
      />
      <button type="button" className="ds-btn ds-btn-primary" disabled={saving || !body.trim()} onClick={() => void save()}>
        {saving ? "保存中…" : "保存"}
      </button>
      <button type="button" className="ds-btn" disabled={saving} onClick={cancel}>
        取消
      </button>
    </div>
  );
}

/**
 * Local-state reply composer:
 * - Persists `{ text, rev }` in parent `draftStore` and tracks `submitting` via reactive parent
 *   `submittingKeys` so switching cards while a reply is in flight stays locked AND re-enables
 *   immediately on a new mount if the in-flight submission fails.
 * - 「收起」 collapses the box while preserving the draft; 「清空」 / `⌘.` clears the draft.
 */
function ReplyComposer(props: {
  draftKey: string;
  draftStore: MutableRefObject<Map<string, DraftRecord>>;
  submitting: boolean;
  onSubmittingChange(key: string, active: boolean): void;
  onNonEmptyChange(nonEmpty: boolean): void;
  onSubmit(body: string, submitRev: number): Promise<boolean>;
  onCollapse(clearDraft: boolean): void;
}) {
  const [text, setText] = useState(() => props.draftStore.current.get(props.draftKey)?.text ?? "");
  const composingRef = useRef(false);
  const submitting = props.submitting;
  const prevNonEmptyRef = useRef(text.trim().length > 0);
  const onNonEmptyChangeRef = useRef(props.onNonEmptyChange);
  onNonEmptyChangeRef.current = props.onNonEmptyChange;

  const updateText = (next: string) => {
    setText(next);
    const prev = props.draftStore.current.get(props.draftKey);
    const nextRev = (prev?.rev ?? 0) + 1;
    if (next) props.draftStore.current.set(props.draftKey, { text: next, rev: nextRev, submitting: prev?.submitting ?? false });
    else props.draftStore.current.delete(props.draftKey);
    const nonEmpty = next.trim().length > 0;
    if (nonEmpty !== prevNonEmptyRef.current) {
      prevNonEmptyRef.current = nonEmpty;
      onNonEmptyChangeRef.current(nonEmpty);
    }
  };

  const submit = async () => {
    if (submitting || props.draftStore.current.get(props.draftKey)?.submitting) return;
    const body = text.trim();
    if (!body) return;
    const prev = props.draftStore.current.get(props.draftKey);
    const submitRev = prev?.rev ?? 1;
    props.draftStore.current.set(props.draftKey, { text, rev: submitRev, submitting: true });
    props.onSubmittingChange(props.draftKey, true);
    try {
      const ok = await props.onSubmit(body, submitRev);
      const latest = props.draftStore.current.get(props.draftKey);
      if (ok && (!latest || latest.rev === submitRev)) {
        props.draftStore.current.delete(props.draftKey);
        if (prevNonEmptyRef.current) {
          prevNonEmptyRef.current = false;
          onNonEmptyChangeRef.current(false);
        }
      } else if (latest) {
        props.draftStore.current.set(props.draftKey, { ...latest, submitting: false });
      }
    } finally {
      props.onSubmittingChange(props.draftKey, false);
    }
  };

  const collapse = (clearDraft: boolean) => {
    if (submitting || props.draftStore.current.get(props.draftKey)?.submitting) return;
    if (clearDraft) {
      props.draftStore.current.delete(props.draftKey);
      if (prevNonEmptyRef.current) {
        prevNonEmptyRef.current = false;
        onNonEmptyChangeRef.current(false);
      }
    }
    props.onCollapse(clearDraft);
  };

  return (
    <div className="ds-card-compose">
      <textarea
        autoFocus
        value={text}
        disabled={submitting}
        placeholder="回复…"
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={(e) => {
          composingRef.current = false;
          updateText(e.currentTarget.value);
        }}
        onChange={(e) => updateText(e.target.value)}
        onKeyDown={(e) => {
          if (submitting || composingRef.current || CommentDraftController.isComposing(e)) return;
          const action = CommentDraftController.keyAction(e, true);
          if (action === "submit") {
            e.preventDefault();
            void submit();
          } else if (action === "cancel") {
            e.preventDefault();
            e.stopPropagation();
            collapse(true);
          }
        }}
      />
      <button type="button" className="ds-btn ds-btn-primary" disabled={submitting || !text.trim()} onClick={() => void submit()}>
        {submitting ? "发送中…" : "发送"}
      </button>
      <button type="button" className="ds-btn" disabled={submitting} onClick={() => collapse(false)} title="收起输入框并保留草稿">
        收起
      </button>
      {text.trim().length > 0 && (
        <button type="button" className="ds-btn" disabled={submitting} onClick={() => collapse(true)} title="清空草稿并关闭">
          清空
        </button>
      )}
    </div>
  );
}

export function CommentRail(props: CommentRailProps) {
  const { threads, activeId } = props;
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [multiSelect, setMultiSelect] = useState(false);
  const [localArchiveOpen, setLocalArchiveOpen] = useState(false);
  const [localAiHandledOpen, setLocalAiHandledOpen] = useState(false);
  const [expandedMsgs, setExpandedMsgs] = useState<Set<string>>(() => new Set());
  const [replyOpen, setReplyOpen] = useState<Record<string, boolean>>({});
  const [replyNonEmpty, setReplyNonEmpty] = useState<Set<string>>(() => new Set());
  const [editing, setEditing] = useState<{ threadId: string; messageId: string; body: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  /** Whole-document note: open flag lives here while draft text persists in `draftStoreRef` without triggering re-renders. */
  const [fileDraftOpen, setFileDraftOpen] = useState(false);
  const draftStoreRef = useRef<Map<string, DraftRecord>>(new Map());
  /** Reactive submitting flags keyed by draftKey (updates only on submit start/finish — zero keystroke re-renders). */
  const [submittingKeys, setSubmittingKeys] = useState<Set<string>>(() => new Set());
  const setDraftSubmitting = (key: string, active: boolean) => {
    setSubmittingKeys((prev) => {
      if (prev.has(key) === active) return prev;
      const next = new Set(prev);
      if (active) next.add(key);
      else next.delete(key);
      return next;
    });
  };
  const [undo, setUndo] = useState<UndoAction | null>(null);
  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const cardScrollRef = useRef<HTMLDivElement>(null);

  const archiveOpen = props.archiveOpen ?? localArchiveOpen;
  const setArchiveOpen = (open: boolean) => {
    setLocalArchiveOpen(open);
    props.onArchiveOpenChange?.(open);
  };
  const aiHandledOpen = props.showAiHandled ?? localAiHandledOpen;
  const setAiHandledOpen = (open: boolean) => {
    setLocalAiHandledOpen(open);
    props.onShowAiHandledChange?.(open);
  };

  useEffect(() => {
    setLocalArchiveOpen(false);
    props.onArchiveOpenChange?.(false);
    setMultiSelect(false);
    setChecked(new Set());
    setExpandedMsgs(new Set());
    setUndo(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.file]);

  const { pending, aiHandled, archived, pendingOrphans } = useMemo(() => partitionThreads(threads), [threads]);
  const draftCardId = props.draft ? DRAFT_CARD_ID : null;
  const focusedId = draftCardId ?? activeId;
  const shownThreads = archiveOpen ? archived : pending;

  // Scroll the right list smoothly only when the focused card changes.
  useEffect(() => {
    const card = focusedId ? cardRefs.current.get(focusedId) : undefined;
    const scroll = cardScrollRef.current;
    if (!card || !scroll || !scroll.contains(card)) return;
    const top = card.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop;
    if (top < scroll.scrollTop || top + card.offsetHeight > scroll.scrollTop + scroll.clientHeight) {
      scroll.scrollTop = Math.max(0, top - 6);
    }
  }, [focusedId, archiveOpen]);

  const selectableThreads = aiHandledOpen ? [...pending, ...aiHandled] : pending;
  const selected = selectableThreads.filter((t) => checked.has(t.id));
  const target = multiSelect ? selected : pending;
  const actionableMarks = useMemo(
    () => (props.marks ?? []).filter((m) => isActionableMarkKind(m.kind) && !m.orphaned),
    [props.marks],
  );
  const navThreads = pending.length > 0 ? pending : aiHandledOpen ? aiHandled : [];
  const activeNavIndex = activeId ? navThreads.findIndex((t) => t.id === activeId) : -1;

  const stepOpen = (delta: -1 | 1) => {
    if (navThreads.length === 0) return;
    const nextIndex = activeNavIndex < 0
      ? (delta > 0 ? 0 : navThreads.length - 1)
      : (activeNavIndex + delta + navThreads.length) % navThreads.length;
    const next = navThreads[nextIndex];
    if (next) props.onSelect(next.id);
  };

  const run = async (key: string, fn: () => Promise<void> | void): Promise<boolean> => {
    setBusy(key);
    try {
      await fn();
      return true;
    } catch {
      // The document owner displays the adapter error. Keep this draft open for retry.
      return false;
    } finally {
      setBusy(null);
    }
  };

  const batchSetStatus = async (ids: string[], status: "open" | "resolved", undoLabel?: string) => {
    if (ids.length === 0) return;
    await run(`batch-${status}`, async () => {
      if (props.onBatchResolve) {
        await props.onBatchResolve(ids, status);
      } else {
        for (const id of ids) await props.onResolve(id, status);
      }
      if (status === "resolved") {
        if (activeId && ids.includes(activeId)) props.onSelect(null);
        setChecked((prev) => {
          const next = new Set(prev);
          for (const id of ids) next.delete(id);
          return next;
        });
        setMultiSelect(false);
        if (undoLabel) setUndo({ kind: "archive", threadIds: ids, label: undoLabel });
      }
    });
  };

  const compose = (intent: "discuss" | "suggest" = "discuss") => {
    if (target.length === 0 && actionableMarks.length === 0) return;
    const ids = target.map((t) => t.id);
    const pointer = buildPointer({
      workdir: props.workdir,
      file: props.file,
      threads: target,
      marks: props.marks,
      intent,
      revision: props.revision,
      humanEdits: props.humanEdits,
    });
    if (intent === "suggest" && props.onSuggest) props.onSuggest(pointer);
    else props.onCompose(pointer);
    if (ids.length > 0) props.onHandOff?.(ids);
    setChecked(new Set());
    setMultiSelect(false);
  };

  /** Whole-document note: sent only with non-empty text; a failure keeps the text in place for retry. */
  const submitFileNote = async (body: string) => {
    setBusy("file-note");
    try {
      return await props.onAddFileNote(body);
    } finally {
      setBusy(null);
    }
  };

  const deleteThread = async (thread: CommentThread) => {
    setConfirmDelete(null);
    await run(`del-${thread.id}`, async () => {
      const removed = (await props.onDeleteThread?.(thread.id)) ?? null;
      if (removed) setUndo({ kind: "delete", thread: removed, label: `已删除「${excerptOf(removed.anchor?.exact ?? "", 24)}」` });
    });
  };

  const showFooter = !archiveOpen && (pending.length > 0 || multiSelect || actionableMarks.length > 0);
  const handledOnly = !archiveOpen && pending.length === 0 && !props.draft && aiHandled.length > 0;

  return (
    <aside
      className={["ds-rail", "ds-rail-list", props.className].filter(Boolean).join(" ")}
      aria-label="批注"
      onKeyDown={(e) => {
        if (!e.altKey || e.metaKey || e.ctrlKey || archiveOpen) return;
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag === "TEXTAREA" || tag === "INPUT") return;
        if (e.key === "]") { e.preventDefault(); stepOpen(1); }
        else if (e.key === "[") { e.preventDefault(); stepOpen(-1); }
      }}
    >
      <div className="ds-rail-scroll">
        <div className="ds-rail-header">
          <div className="ds-rail-head">
            {archiveOpen ? (
              <>
                <span className="ds-rail-archive-title">已归档 · {archived.length} 条</span>
                <span className="ds-spacer" />
                <button type="button" className="ds-btn" onClick={() => setArchiveOpen(false)}>
                  返回待处理
                </button>
              </>
            ) : (
              <>
                {navThreads.length > 0 ? (
                  <span className="ds-rail-nav" role="group" aria-label="未解决批注导航">
                    <button type="button" className="ds-btn ds-icon-btn" aria-label="上一条未解决批注" title="上一条未解决批注 (⌥[)" onClick={() => stepOpen(-1)}>
                      ‹
                    </button>
                    <span className="ds-rail-nav-count">
                      {activeNavIndex >= 0 ? `${activeNavIndex + 1}/${navThreads.length}` : `${navThreads.length}`}
                    </span>
                    <button type="button" className="ds-btn ds-icon-btn" aria-label="下一条未解决批注" title="下一条未解决批注 (⌥])" onClick={() => stepOpen(1)}>
                      ›
                    </button>
                  </span>
                ) : (
                  <span className="ds-rail-archive-title">批注</span>
                )}
                <span className="ds-spacer" />
                <button
                  type="button"
                  className="ds-btn"
                  onClick={() => {
                    props.onStartNewRound?.();
                    setFileDraftOpen(true);
                  }}
                  aria-expanded={fileDraftOpen}
                  title="对整篇文档写一条意见"
                >
                  整篇
                </button>
                {selectableThreads.length > 0 && !multiSelect && (
                  <button type="button" className="ds-btn" onClick={() => setMultiSelect(true)} title="挑选几条再发给对话或批量归档">
                    多选
                  </button>
                )}
                {multiSelect && (
                  <button type="button" className="ds-btn ds-on" onClick={() => { setMultiSelect(false); setChecked(new Set()); }}>
                    取消
                  </button>
                )}
                {archived.length > 0 && !multiSelect && (
                  <button
                    type="button"
                    className="ds-btn ds-rail-archive-btn"
                    onClick={() => { setArchiveOpen(true); setMultiSelect(false); setChecked(new Set()); }}
                    title={`展开右上角归档区，查看或恢复 ${archived.length} 条历史批注`}
                  >
                    归档 {archived.length} ▾
                  </button>
                )}
                {props.canPin && props.onTogglePin && (
                  <button
                    type="button"
                    className={`ds-btn ds-icon-btn${props.pinned ? " ds-on" : ""}`}
                    onClick={props.onTogglePin}
                    title={props.pinned ? "取消固定（恢复浮层不挤压正文）" : "固定到右侧（宽屏常驻）"}
                    aria-label={props.pinned ? "取消固定批注栏" : "固定批注栏"}
                    aria-pressed={props.pinned}
                  >
                    <svg width="14" height="14" viewBox="0 0 16 16" fill={props.pinned ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M5.5 2.5h5l-.8 3.6 2 2v1H4.3v-1l2-2-.8-3.6z" />
                      <line x1="8" y1="9.1" x2="8" y2="13.8" />
                    </svg>
                  </button>
                )}
                {props.onClose && (
                  <button
                    type="button"
                    className="ds-btn ds-icon-btn"
                    onClick={props.onClose}
                    title="收起批注栏"
                    aria-label="收起批注栏"
                  >
                    ✕
                  </button>
                )}
              </>
            )}
          </div>

          {undo && (
            <div className="ds-rail-orphans ds-undo" role="status">
              <span className="ds-undo-label">{undo.label}</span>
              <span className="ds-spacer" />
              <button
                type="button"
                className="ds-btn"
                disabled={busy !== null}
                onClick={() =>
                  void run("undo", async () => {
                    if (undo.kind === "archive") {
                      if (props.onBatchResolve) await props.onBatchResolve(undo.threadIds, "open");
                      else for (const id of undo.threadIds) await props.onResolve(id, "open");
                    } else if (undo.message && props.onRestoreMessage) {
                      await props.onRestoreMessage(undo.thread, undo.message);
                    } else {
                      await props.onRestoreThread?.(undo.thread);
                    }
                    setUndo(null);
                  })
                }
              >
                撤销
              </button>
              <button type="button" className="ds-btn" onClick={() => setUndo(null)}>
                知道了
              </button>
            </div>
          )}

          {!archiveOpen && !props.reviewActive && pendingOrphans.length > 0 && (
            <details className="ds-rail-orphan-details">
              <summary>
                <span className="ds-rail-orphan-summary-text">{pendingOrphans.length} 条批注的原文已被改写</span>
                <span className="ds-rail-orphan-caret" aria-hidden="true">▾</span>
              </summary>
              <div className="ds-rail-orphan-list">
                {pendingOrphans.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    className="ds-btn ds-rail-orphan-item"
                    title={t.anchor?.exact ?? t.messages[0]?.body ?? ""}
                    onClick={(event) => {
                      event.currentTarget.closest("details")?.removeAttribute("open");
                      props.onSelect(t.id);
                    }}
                  >
                    {excerptOf(t.anchor?.exact ?? t.messages[0]?.body ?? "批注", 26)}
                  </button>
                ))}
                <div className="ds-rail-orphan-actions">
                  <button
                    type="button"
                    className="ds-btn"
                    disabled={busy !== null}
                    onClick={(event) => {
                      event.currentTarget.closest("details")?.removeAttribute("open");
                      void batchSetStatus(pendingOrphans.map((t) => t.id), "resolved", `已归档 ${pendingOrphans.length} 条批注`);
                    }}
                  >
                    全部归档
                  </button>
                </div>
              </div>
            </details>
          )}

          {!archiveOpen && aiHandled.length > 0 && (
            <div className={`ds-rail-handled${aiHandledOpen ? " ds-rail-handled-open" : ""}`} role="region" aria-label="AI 已处理批注">
              <div className="ds-rail-handled-bar">
                <button
                  type="button"
                  className="ds-rail-handled-toggle"
                  aria-expanded={aiHandledOpen}
                  onClick={() => setAiHandledOpen(!aiHandledOpen)}
                  title={aiHandledOpen ? "收起 AI 已处理的批注" : "展开查看 AI 回复或逐条复核"}
                >
                  <span className="ds-rail-handled-check" aria-hidden="true">✓</span>
                  <span className="ds-rail-handled-label">AI 已处理 {aiHandled.length} 条</span>
                  <span className="ds-rail-handled-caret" aria-hidden="true">{aiHandledOpen ? "▾" : "▸"}</span>
                </button>
                <button
                  type="button"
                  className="ds-btn ds-rail-handled-archive"
                  disabled={busy !== null}
                  onClick={() => void batchSetStatus(aiHandled.map((t) => t.id), "resolved", `已归档 AI 处理的 ${aiHandled.length} 条批注`)}
                  title="将这批 AI 已回复的批注全部移入归档（可随时撤销或恢复）"
                >
                  全部归档
                </button>
              </div>
              {aiHandledOpen && (
                <div className={`ds-rail-handled-list${handledOnly ? " ds-rail-handled-list-tall" : ""}`}>
                  {aiHandled.map((thread) => renderCard(thread, "handled"))}
                </div>
              )}
            </div>
          )}

          {!archiveOpen && fileDraftOpen && (() => {
            const fileNoteKey = `fileNote::${props.workdir}::${props.file}`;
            return (
              <FileNoteComposer
                draftKey={fileNoteKey}
                draftStore={draftStoreRef}
                submitting={submittingKeys.has(fileNoteKey)}
                onSubmittingChange={setDraftSubmitting}
                busy={busy === "file-note"}
                onSubmit={submitFileNote}
                onCancel={() => setFileDraftOpen(false)}
              />
            );
          })()}

          {!archiveOpen && pending.length === 0 && !props.draft && !fileDraftOpen && (
            <div className="ds-rail-empty">
              {aiHandled.length > 0
                ? "本轮批注已由 AI 回复；开启下一轮批注时会自动归档，也可直接点上方「全部归档」。"
                : archived.length > 0
                  ? "当前没有待处理批注；历史记录保存在右上角「归档」中。"
                  : "划选正文后点「批注」，或在空行按 ⌘⇧M / 右键添加插入点批注；也可以写一条整篇批注。"}
            </div>
          )}
          {archiveOpen && archived.length === 0 && (
            <div className="ds-rail-empty">暂无已归档批注。</div>
          )}
        </div>

        <div className="ds-rail-card-scroll" ref={cardScrollRef}>
          <div className="ds-rail-list-items">
            {!archiveOpen && renderDraft()}
            {shownThreads.map((thread) => renderCard(thread, archiveOpen ? "archived" : "pending"))}
          </div>
        </div>

        {showFooter && (
          <div className="ds-rail-footer" role="region" aria-label="批注操作">
            {multiSelect && (
              <div className="ds-rail-footer-select">
                <span>已选 {selected.length} / {selectableThreads.length} 条</span>
                <span className="ds-rail-footer-select-btns">
                  {selected.length > 0 && (
                    <button
                      type="button"
                      className="ds-btn"
                      disabled={busy !== null}
                      onClick={() => void batchSetStatus(selected.map((t) => t.id), "resolved", `已归档 ${selected.length} 条批注`)}
                    >
                      归档所选
                    </button>
                  )}
                  <button type="button" className="ds-btn" onClick={() => setChecked(new Set(selectableThreads.map((t) => t.id)))}>
                    全选
                  </button>
                </span>
              </div>
            )}
            <div className="ds-rail-footer-actions">
              <button
                type="button"
                className="ds-btn"
                disabled={target.length === 0 && actionableMarks.length === 0}
                onClick={() => compose("suggest")}
                title={
                  target.length === 0 && actionableMarks.length > 0
                    ? "让 AI 根据划出的待改标记生成逐处可审的修改建议"
                    : multiSelect
                      ? "让 AI 根据勾选的批注生成逐处可审的修改建议"
                      : "让 AI 根据全部待处理批注生成修改建议"
                }
              >
                修改建议
              </button>
              <button
                type="button"
                className="ds-btn ds-btn-primary"
                disabled={target.length === 0 && actionableMarks.length === 0}
                onClick={() => compose("discuss")}
                title={
                  target.length === 0 && actionableMarks.length > 0
                    ? "把这批待改划线标记（AI 味重 / 需重写）发给 AI 直接修改"
                    : multiSelect
                      ? "把勾选的批注发给左侧对话"
                      : "把全部待处理批注发给左侧对话"
                }
              >
                {target.length === 0 && actionableMarks.length > 0
                  ? `发给 AI 修改 (${actionableMarks.length} 处标记)`
                  : `与 AI 讨论${multiSelect ? `这 ${selected.length} 条` : `这 ${pending.length} 条`}`}
              </button>
            </div>
          </div>
        )}
      </div>
    </aside>
  );

  function renderDraft() {
    if (!props.draft) return null;
    return (
      <DraftCard
        draft={props.draft}
        text={props.draftDraftText ?? ""}
        submitting={props.draftSubmitting ?? false}
        error={props.draftError ?? null}
        cardRef={(el) => {
          if (el) cardRefs.current.set(DRAFT_CARD_ID, el);
          else cardRefs.current.delete(DRAFT_CARD_ID);
        }}
        onText={(text) => props.onDraftText?.(text)}
        onComposingChange={props.onDraftComposingChange}
        onSubmit={() => props.onDraftSubmit?.()}
        onCancel={() => props.onDraftCancel?.()}
      />
    );
  }

  function renderCard(thread: CommentThread, bucket: "pending" | "handled" | "archived") {
    const isActive = thread.id === activeId;
    const isInsertion = thread.scope === "selection" && thread.anchor?.exact === "";
    const summary = excerptOf(thread.messages[0]?.body ?? "") || excerptOf(thread.anchor?.exact ?? "") || "批注";
    const location = thread.scope === "file"
      ? "整篇"
      : thread.resolvedRange
        ? (isInsertion ? `第 ${thread.resolvedRange.startLine} 行 · 插入点` : `第 ${thread.resolvedRange.startLine} 行`)
        : bucket === "handled"
          ? "原文已改写"
          : bucket === "archived"
            ? "已归档"
            : "原文已变化";
    const isFile = thread.scope === "file";
    const replyDraftKey = `reply::${props.workdir}::${props.file}::${thread.id}`;
    const hasDraft = replyNonEmpty.has(thread.id) || (draftStoreRef.current.get(replyDraftKey)?.text.trim().length ?? 0) > 0;
    const msgCount = thread.messages.length;
    return (
      <div
        key={thread.id}
        ref={(el) => {
          if (el) cardRefs.current.set(thread.id, el);
          else cardRefs.current.delete(thread.id);
        }}
        className={[
          "ds-card",
          "ds-card-list",
          isActive ? "ds-card-active" : "ds-card-compact",
          bucket === "archived" && "ds-card-resolved",
          bucket === "handled" && "ds-card-handled",
          bucket === "pending" && thread.orphaned && "ds-card-orphan",
        ]
          .filter(Boolean)
          .join(" ")}
        data-thread={thread.id}
      >
        <div className="ds-card-summary-row">
          {multiSelect && bucket !== "archived" && (
            <label className="ds-card-check">
              <input
                type="checkbox"
                aria-label={`选择批注：${summary}`}
                checked={checked.has(thread.id)}
                onChange={(event) => {
                  const isChecked = event.currentTarget.checked;
                  setChecked((previous) => {
                    const next = new Set(previous);
                    if (isChecked) next.add(thread.id);
                    else next.delete(thread.id);
                    return next;
                  });
                }}
              />
            </label>
          )}
          <button type="button" className="ds-card-summary" aria-expanded={isActive} title={`${location} · ${summary}`} onClick={() => props.onSelect(isActive ? null : thread.id)}>
            <span className="ds-card-summary-location">{location}</span>
            {isActive ? (
              <>
                {bucket === "archived" && <span className="ds-card-badge">已归档</span>}
                {bucket === "handled" && <span className="ds-card-badge ds-card-badge-handled">AI 已回复</span>}
                <span className="ds-spacer" />
              </>
            ) : (
              <>
                <span className="ds-card-summary-text">{summary}</span>
                {hasDraft && <span className="ds-card-badge ds-card-badge-draft" title="有未发送的回复草稿">草稿</span>}
                {bucket === "handled" && !hasDraft && <span className="ds-card-badge ds-card-badge-handled">已回复</span>}
                {msgCount > 1 && bucket !== "handled" && <span className="ds-card-badge" title={`共 ${msgCount} 条讨论`}>{msgCount}</span>}
              </>
            )}
            <span className="ds-card-summary-chevron" aria-hidden="true">{isActive ? "▴" : "›"}</span>
          </button>
          {bucket === "archived" && !isActive && (
            <button
              type="button"
              className="ds-btn ds-card-restore-quick"
              disabled={busy === thread.id}
              title="恢复为待处理批注"
              onClick={(event) => {
                event.stopPropagation();
                void run(thread.id, async () => {
                  await props.onResolve(thread.id, "open");
                });
              }}
            >
              恢复
            </button>
          )}
        </div>
        {isActive && (
          <div className="ds-card-detail">
            {!isFile && thread.anchor?.exact && (thread.orphaned || bucket === "archived" || bucket === "handled") && (
              <div className="ds-card-quote" title={thread.anchor.exact}>
                “{excerptOf(thread.anchor.exact, 54)}”
              </div>
            )}
            {(() => {
              const soloMsg = props.onEditMessage && !replyOpen[thread.id]
                ? getDirectEditableSoloMessage(thread, props.author)
                : null;
              if (soloMsg) {
                return (
                  <div className="ds-card-msg ds-card-mine">
                    <div className="ds-card-msg-head">
                      <span className="ds-card-speaker">{speakerOf(soloMsg, props.author)}</span>
                      <span className="ds-card-time">{fmtTime(soloMsg.createdAt)}</span>
                    </div>
                    <DirectNoteEditor
                      threadId={thread.id}
                      messageId={soloMsg.id}
                      initialBody={soloMsg.body}
                      busy={busy === thread.id}
                      onSave={(tid, mid, body) => props.onEditMessage?.(tid, mid, body)}
                    />
                  </div>
                );
              }
              return thread.messages.map((m) => {
              const mine = m.role === "human" && m.author === props.author;
              const key = `${thread.id}:${m.id}`;
              const suggestion = m.role === "agent" && props.onReviewSuggestion ? readSuggestion(m.body) : null;
              const isEditing = editing?.threadId === thread.id && editing.messageId === m.id;
              return (
                <div key={m.id} className={`ds-card-msg ${mine ? "ds-card-mine" : ""}`}>
                  <div className="ds-card-msg-head">
                    <span className={`ds-card-speaker ${m.role === "agent" ? "ds-card-agent" : ""}`}>{speakerOf(m, props.author)}</span>
                    <span className="ds-card-time">{fmtTime(m.createdAt)}</span>
                    {mine && props.onEditMessage && !isEditing && (
                      <span className="ds-card-msg-inline-actions">
                        <button
                          type="button"
                          className="ds-btn ds-msg-inline-btn"
                          onClick={(e) => {
                            e.stopPropagation();
                            setEditing({ threadId: thread.id, messageId: m.id, body: m.body });
                          }}
                        >
                          编辑
                        </button>
                        {thread.messages.length > 1 && props.onDeleteMessage && (
                          <button
                            type="button"
                            className="ds-btn ds-msg-inline-btn ds-msg-inline-del"
                            onClick={(e) => {
                              e.stopPropagation();
                              void run(`delm-${m.id}`, async () => {
                                const removed = (await props.onDeleteMessage?.(thread.id, m.id)) ?? null;
                                if (removed && "thread" in removed) setUndo({ kind: "delete", thread: removed.thread, label: `已删除「${excerptOf(removed.thread.anchor?.exact ?? "", 24)}」及其讨论` });
                                else if (removed && "message" in removed) setUndo({ kind: "delete", thread, message: removed.message, label: `已删除一条消息` });
                              });
                            }}
                          >
                            删除
                          </button>
                        )}
                      </span>
                    )}
                  </div>
                  {isEditing ? (() => {
                    const editKey = `edit::${props.workdir}::${props.file}::${thread.id}::${m.id}`;
                    return (
                      <InlineMessageEditor
                        key={`${thread.id}:${m.id}`}
                        draftKey={editKey}
                        draftStore={draftStoreRef}
                        submitting={submittingKeys.has(editKey)}
                        onSubmittingChange={setDraftSubmitting}
                        initialBody={editing.body}
                        onSave={async (nextBody, submitRev) => {
                          const ok = await run(`edit-${m.id}`, async () => {
                            await props.onEditMessage?.(thread.id, m.id, nextBody);
                          });
                          const latest = draftStoreRef.current.get(editKey);
                          if (ok && (!latest || latest.rev === submitRev)) {
                            setEditing((cur) => (cur?.threadId === thread.id && cur.messageId === m.id ? null : cur));
                          }
                          return ok;
                        }}
                        onCancel={() => setEditing(null)}
                      />
                    );
                  })() : (() => {
                    const displayText = suggestion ? suggestion.text : m.body;
                    const longMsg = isLongMessage(displayText);
                    const msgExpanded = expandedMsgs.has(key);
                    return (
                      <div className="ds-card-body-wrap">
                        <div
                          className={[
                            "ds-card-body",
                            mine && props.onEditMessage && "ds-card-body-editable",
                            longMsg && !msgExpanded && "ds-card-body-clamped",
                            longMsg && msgExpanded && "ds-card-body-scroll",
                          ].filter(Boolean).join(" ")}
                          title={mine && props.onEditMessage ? "双击直接编辑" : undefined}
                          onDoubleClick={mine && props.onEditMessage ? () => setEditing({ threadId: thread.id, messageId: m.id, body: m.body }) : undefined}
                        >
                          {displayText}
                        </div>
                        {longMsg && (
                          <button
                            type="button"
                            className="ds-card-body-toggle"
                            aria-expanded={msgExpanded}
                            onClick={(e) => {
                              e.stopPropagation();
                              setExpandedMsgs((prev) => {
                                const next = new Set(prev);
                                if (next.has(key)) next.delete(key);
                                else next.add(key);
                                return next;
                              });
                            }}
                          >
                            {msgExpanded ? "收起 ▴" : `展开全部（${displayText.length} 字） ▾`}
                          </button>
                        )}
                        {suggestion && <button type="button" className="ds-btn" onClick={() => props.onReviewSuggestion?.(thread, suggestion.edit)}>审阅这条建议</button>}
                      </div>
                    );
                  })()}
                </div>
              );
            });
            })()}
            <div className="ds-card-actions">
              <button
                type="button"
                className="ds-btn"
                onClick={() => {
                  setReplyOpen((d) => ({ ...d, [thread.id]: true }));
                }}
              >
                回复
              </button>
              <button
                type="button"
                className="ds-btn"
                disabled={busy === thread.id}
                title={thread.status === "open" ? "标记为已解决并移入归档" : "重新打开并移回待处理列表"}
                onClick={() =>
                  void run(thread.id, async () => {
                    const nextStatus = thread.status === "open" ? "resolved" : "open";
                    await props.onResolve(thread.id, nextStatus);
                    if (nextStatus === "resolved") {
                      if (isActive) {
                        const remaining = navThreads.filter((t) => t.id !== thread.id);
                        const next = remaining[Math.min(Math.max(0, activeNavIndex), remaining.length - 1)] ?? null;
                        props.onSelect(next?.id ?? null);
                      }
                      setUndo({ kind: "archive", threadIds: [thread.id], label: `已归档「${excerptOf(summary, 18)}」` });
                    }
                  })
                }
              >
                {thread.status === "open" ? "解决" : "恢复"}
              </button>
              {props.onDeleteThread && (
                confirmDelete === thread.id ? (
                  <>
                    <button type="button" className="ds-btn ds-btn-reject" disabled={busy === thread.id} onClick={() => void deleteThread(thread)}>
                      {thread.messages.length > 1 ? `确认删除整串（${thread.messages.length} 条）` : "确认删除"}
                    </button>
                    <button type="button" className="ds-btn" onClick={() => setConfirmDelete(null)}>
                      取消
                    </button>
                  </>
                ) : (
                  <button type="button" className="ds-btn" onClick={() => setConfirmDelete(thread.id)}>
                    删除
                  </button>
                )
              )}
            </div>
            {replyOpen[thread.id] && (
              <ReplyComposer
                key={replyDraftKey}
                draftKey={replyDraftKey}
                draftStore={draftStoreRef}
                submitting={submittingKeys.has(replyDraftKey)}
                onSubmittingChange={setDraftSubmitting}
                onNonEmptyChange={(nonEmpty) =>
                  setReplyNonEmpty((prev) => {
                    if (prev.has(thread.id) === nonEmpty) return prev;
                    const next = new Set(prev);
                    if (nonEmpty) next.add(thread.id);
                    else next.delete(thread.id);
                    return next;
                  })
                }
                onSubmit={async (body, submitRev) => {
                  const ok = await run(`${thread.id}:reply`, async () => {
                    await props.onReply(thread.id, body);
                  });
                  const latest = draftStoreRef.current.get(replyDraftKey);
                  if (ok && (!latest || latest.rev === submitRev)) {
                    setReplyOpen((d) => {
                      const next = { ...d };
                      delete next[thread.id];
                      return next;
                    });
                  }
                  return ok;
                }}
                onCollapse={() =>
                  setReplyOpen((d) => {
                    const next = { ...d };
                    delete next[thread.id];
                    return next;
                  })
                }
              />
            )}
          </div>
        )}
      </div>
    );
  }
}
