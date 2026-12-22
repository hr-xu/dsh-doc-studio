/**
 * Direct inline sticky-note editor for solo human comments (single open human
 * message before AI has replied).
 *
 * Designed for personal Local-first writing: opening a comment reveals an
 * immediately editable borderless textarea instead of hiding "Edit" behind a
 * multi-player overflow menu. Edits auto-save on blur or unmount (e.g. clicking
 * back into the document or switching to another highlight), Enter / ⌘↵ saves
 * right away, ⌘. reverts unsaved edits (or closes when clean), and Escape is
 * reserved 100% for Chinese IME.
 */
import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { CommentDraftController } from "../comment-draft.js";
import type { CommentMessage, CommentThread } from "../types.js";

/** Returns the solo message when a thread is a single open human comment by the current author. */
export function getDirectEditableSoloMessage(thread: CommentThread, author: string): CommentMessage | null {
  if (thread.status !== "open" || thread.messages.length !== 1) return null;
  const solo = thread.messages[0];
  if (!solo || solo.role !== "human" || solo.author !== author) return null;
  return solo;
}

/** Single open human comment authored by the current user (no AI reply yet). */
export function isDirectEditableSoloThread(thread: CommentThread, author: string): boolean {
  return getDirectEditableSoloMessage(thread, author) !== null;
}

export interface DirectNoteEditorProps {
  threadId: string;
  messageId: string;
  initialBody: string;
  autoFocus?: boolean;
  busy?: boolean;
  /** Set to true right before deleting the thread so unmount does not flush an edit. */
  skipFlushRef?: MutableRefObject<boolean>;
  onSave(threadId: string, messageId: string, body: string): Promise<void> | void;
  onClose?(): void;
}

export function DirectNoteEditor(props: DirectNoteEditorProps) {
  const { threadId, messageId, initialBody, autoFocus = false, busy = false, skipFlushRef, onSave, onClose } = props;
  const [value, setValue] = useState(initialBody);
  const [saving, setSaving] = useState(false);
  const [savedHint, setSavedHint] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;

  // Track the latest persisted body and any pending dirty edit for blur/unmount flush.
  const baseBodyRef = useRef(initialBody);
  const pendingRef = useRef<{ threadId: string; messageId: string; body: string } | null>(null);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resizeRafRef = useRef<number | null>(null);

  useEffect(() => {
    const prevBase = baseBodyRef.current;
    baseBodyRef.current = initialBody;
    setValue((cur) => (cur === prevBase ? initialBody : cur));
  }, [initialBody]);

  // Keep pendingRef in sync so unmount (e.g. clicking outside the popover) flushes edits cleanly.
  const trimmed = value.trim();
  const dirty = trimmed.length > 0 && trimmed !== baseBodyRef.current.trim();
  pendingRef.current = dirty ? { threadId, messageId, body: trimmed } : null;

  useEffect(() => {
    return () => {
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
      if (resizeRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(resizeRafRef.current);
      }
      if (skipFlushRef?.current || composingRef.current) return;
      const pending = pendingRef.current;
      if (pending) {
        pendingRef.current = null;
        void onSaveRef.current(pending.threadId, pending.messageId, pending.body);
      }
    };
  }, [skipFlushRef]);

  // Focus at the end of existing text when autoFocus is requested.
  useEffect(() => {
    if (!autoFocus) return;
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    const len = el.value.length;
    try {
      el.setSelectionRange(len, len);
    } catch {
      // Ignore selection errors in non-DOM test environments.
    }
  }, [autoFocus, threadId, messageId]);

  const resizeTextarea = () => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const nextHeight = Math.min(220, Math.max(44, el.scrollHeight));
    el.style.height = `${nextHeight}px`;
  };

  const scheduleResize = () => {
    if (composingRef.current) return;
    if (typeof requestAnimationFrame !== "function") {
      resizeTextarea();
      return;
    }
    if (resizeRafRef.current !== null) cancelAnimationFrame(resizeRafRef.current);
    resizeRafRef.current = requestAnimationFrame(() => {
      resizeRafRef.current = null;
      if (!composingRef.current) resizeTextarea();
    });
  };

  // Auto-size height up to 220px via a single rAF so Chinese IME commit paints immediately
  // without forcing synchronous double layout reflows in `compositionend` + `useLayoutEffect`.
  useEffect(() => {
    scheduleResize();
  }, [value]);

  const flashSaved = () => {
    setSavedHint(true);
    if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    savedTimerRef.current = setTimeout(() => setSavedHint(false), 1400);
  };

  const commit = async () => {
    if (composingRef.current) return;
    const next = value.trim();
    if (!next) {
      // Never wipe a comment to empty; revert to the last saved body.
      setValue(baseBodyRef.current);
      pendingRef.current = null;
      return;
    }
    if (next === baseBodyRef.current.trim()) return;
    pendingRef.current = null;
    setSaving(true);
    try {
      await onSaveRef.current(threadId, messageId, next);
      baseBodyRef.current = next;
      setValue(next);
      flashSaved();
    } catch {
      pendingRef.current = { threadId, messageId, body: next };
    } finally {
      setSaving(false);
    }
  };

  const revert = () => {
    pendingRef.current = null;
    setValue(baseBodyRef.current);
    setSavedHint(false);
  };

  return (
    <div className="ds-direct-note">
      <textarea
        ref={textareaRef}
        className="ds-direct-note-input"
        aria-label="编辑批注内容"
        value={value}
        disabled={busy || saving}
        rows={2}
        placeholder="写下你的批注…"
        onClick={(e) => e.stopPropagation()}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={(e) => {
          composingRef.current = false;
          setValue(e.currentTarget.value);
          // Even when the final committed string equals the previous React state, ensure height updates once via rAF.
          scheduleResize();
        }}
        onChange={(e) => {
          setValue(e.target.value);
          if (savedHint) setSavedHint(false);
        }}
        onBlur={() => {
          if (skipFlushRef?.current || composingRef.current) return;
          void commit();
        }}
        onKeyDown={(e) => {
          if (composingRef.current || CommentDraftController.isComposing(e)) return;
          const action = CommentDraftController.keyAction(e, true);
          if (action === "submit") {
            e.preventDefault();
            e.stopPropagation();
            void commit();
          } else if (action === "cancel") {
            e.preventDefault();
            e.stopPropagation();
            if (value !== baseBodyRef.current) revert();
            else onClose?.();
          }
        }}
      />
      {(dirty || savedHint) && (
        <div className="ds-direct-note-bar">
          {dirty ? (
            <>
              <span className="ds-draft-hint">Enter 保存 · ⌘. 撤销</span>
              <span className="ds-spacer" />
              <button
                type="button"
                className="ds-btn"
                disabled={busy || saving}
                onMouseDown={(e) => e.preventDefault()}
                onClick={revert}
              >
                撤销
              </button>
              <button
                type="button"
                className="ds-btn ds-btn-primary"
                disabled={busy || saving || !trimmed}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void commit()}
              >
                {saving ? "保存中…" : "保存"}
              </button>
            </>
          ) : (
            <span className="ds-direct-note-saved">已保存</span>
          )}
        </div>
      )}
    </div>
  );
}
