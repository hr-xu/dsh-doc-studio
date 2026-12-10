/**
 * Notion-style borderless floating comment popover.
 *
 * Shown right beside the highlighted text or insertion point whenever the right
 * list rail is collapsed: clicking a highlight opens this quiet popover in place
 * without pushing open a sidebar, and clicking outside or pressing Escape closes it.
 */
import { useState } from "react";
import { CommentDraftController, type PendingDraft } from "../comment-draft.js";
import { isAgentHandledThread } from "../thread-state.js";
import { readSuggestion, type ThreadSuggestion } from "../thread-suggestion.js";
import type { CommentMessage, CommentThread } from "../types.js";
import { DraftCard } from "./CommentRail.js";

export interface FloatingCommentPopoverProps {
  top: number;
  author: string;
  openCount: number;
  /** Either an active existing thread or a new unsaved comment draft. */
  thread?: CommentThread | null;
  draft?: PendingDraft | null;
  draftText?: string;
  draftSubmitting?: boolean;
  draftError?: string | null;
  onDraftText?(text: string): void;
  onDraftSubmit?(): void;
  onDraftCancel?(): void;
  onReply(threadId: string, body: string): Promise<void> | void;
  onResolve(threadId: string, status: "open" | "resolved"): Promise<void> | void;
  onEditMessage?(threadId: string, messageId: string, body: string): Promise<void>;
  onDeleteMessage?(threadId: string, messageId: string): Promise<unknown>;
  onDeleteThread?(threadId: string): Promise<unknown>;
  onReviewSuggestion?(thread: CommentThread, edit: ThreadSuggestion): void;
  onOpenRail(): void;
  onClose(): void;
}

function fmtTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ""
    : `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function speakerOf(m: CommentMessage, author: string): string {
  if (m.role === "human") return m.author === author ? "我" : m.author || "我";
  return m.author || "AI";
}

function isLongMessage(text: string): boolean {
  return text.length > 160 || text.split("\n").length > 5;
}

export function FloatingCommentPopover(props: FloatingCommentPopoverProps) {
  const { top, thread, draft, author, openCount } = props;
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyText, setReplyText] = useState("");
  const [editing, setEditing] = useState<{ messageId: string; body: string } | null>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [expandedMsgs, setExpandedMsgs] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);

  if (draft) {
    return (
      <div
        className="ds-float-comment ds-float-comment-draft"
        style={{ top: `clamp(8px, ${top}px, max(8px, calc(100% - 260px)))` }}
        role="dialog"
        aria-label="新批注"
        onKeyDown={(e) => {
          e.stopPropagation();
          if (CommentDraftController.isCancelShortcut(e)) {
            e.preventDefault();
            props.onDraftCancel?.();
          }
        }}
      >
        <DraftCard
          draft={draft}
          text={props.draftText ?? ""}
          submitting={props.draftSubmitting ?? false}
          error={props.draftError ?? null}
          onText={(t) => props.onDraftText?.(t)}
          onSubmit={() => props.onDraftSubmit?.()}
          onCancel={() => props.onDraftCancel?.()}
        />
      </div>
    );
  }

  if (!thread) return null;

  const isInsertion = thread.scope === "selection" && thread.anchor?.exact === "";
  const location = thread.scope === "file"
    ? "整篇"
    : thread.resolvedRange
      ? (isInsertion ? `第 ${thread.resolvedRange.startLine} 行 · 插入点` : `第 ${thread.resolvedRange.startLine} 行`)
      : "原文已变化";
  const handled = isAgentHandledThread(thread);

  const run = async (fn: () => Promise<unknown> | unknown) => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };

  const submitReply = async () => {
    const body = replyText.trim();
    if (!body || busy) return;
    await run(async () => {
      await props.onReply(thread.id, body);
      setReplyText("");
      setReplyOpen(false);
    });
  };

  return (
    <div
      className="ds-float-comment"
      style={{ top: `clamp(8px, ${top}px, max(8px, calc(100% - 340px)))` }}
      role="dialog"
      aria-label="批注详情"
      onKeyDown={(e) => {
        e.stopPropagation();
        if (CommentDraftController.isComposing(e)) return;
        if (CommentDraftController.isCancelShortcut(e)) {
          e.preventDefault();
          if (editing) setEditing(null);
          else if (replyOpen) setReplyOpen(false);
          else props.onClose();
          return;
        }
        if (e.key === "Escape") {
          // Leave Esc 100% to IME whenever focus is in any text input (reply/edit).
          if (CommentDraftController.isTextInputTarget(e.target) || editing || replyOpen) return;
          e.preventDefault();
          props.onClose();
        }
      }}
    >
      <div className="ds-float-comment-head">
        <span className="ds-card-summary-location">{location}</span>
        {handled && <span className="ds-card-badge ds-card-badge-handled">AI 已回复</span>}
        {thread.status === "resolved" && <span className="ds-card-badge">已归档</span>}
        <span className="ds-spacer" />
        <button
          type="button"
          className="ds-btn ds-float-list-btn"
          title="展开右侧批注列表"
          onClick={props.onOpenRail}
        >
          列表{openCount > 0 ? ` ${openCount}` : ""} ↗
        </button>
        <button type="button" className="ds-btn ds-icon-btn" aria-label="关闭" title="关闭 (Esc)" onClick={props.onClose}>
          ✕
        </button>
      </div>

      <div className="ds-float-comment-msgs">
        {thread.messages.map((m) => {
          const mine = m.role === "human" && m.author === author;
          const suggestion = m.role === "agent" && props.onReviewSuggestion ? readSuggestion(m.body) : null;
          const displayText = suggestion ? suggestion.text : m.body;
          const longMsg = isLongMessage(displayText);
          const msgExpanded = expandedMsgs.has(m.id);
          const isEditing = editing?.messageId === m.id;
          return (
            <div key={m.id} className={`ds-card-msg ${mine ? "ds-card-mine" : ""}`}>
              <div className="ds-card-msg-head">
                <span className={`ds-card-speaker ${m.role === "agent" ? "ds-card-agent" : ""}`}>{speakerOf(m, author)}</span>
                <span className="ds-card-time">{fmtTime(m.createdAt)}</span>
                {mine && props.onEditMessage && (
                  <span className="ds-card-menu">
                    <button
                      type="button"
                      className="ds-btn ds-icon-btn"
                      aria-label="消息菜单"
                      onClick={(e) => { e.stopPropagation(); setMenuFor(menuFor === m.id ? null : m.id); }}
                    >
                      …
                    </button>
                    {menuFor === m.id && (
                      <span className="ds-card-menu-pop">
                        <button
                          type="button"
                          className="ds-btn"
                          onClick={() => {
                            setEditing({ messageId: m.id, body: m.body });
                            setMenuFor(null);
                          }}
                        >
                          编辑
                        </button>
                        <button
                          type="button"
                          className="ds-btn ds-btn-reject"
                          onClick={() => {
                            setMenuFor(null);
                            void run(async () => {
                              await props.onDeleteMessage?.(thread.id, m.id);
                            });
                          }}
                        >
                          删除
                        </button>
                      </span>
                    )}
                  </span>
                )}
              </div>
              {isEditing ? (
                <div className="ds-card-compose ds-float-compose">
                  <textarea
                    autoFocus
                    value={editing.body}
                    onChange={(e) => setEditing({ ...editing, body: e.target.value })}
                    onKeyDown={(e) => {
                      if (CommentDraftController.isCancelShortcut(e)) {
                        e.preventDefault();
                        e.stopPropagation();
                        setEditing(null);
                      }
                    }}
                  />
                  <div className="ds-draft-actions">
                    <span className="ds-spacer" />
                    <button type="button" className="ds-btn" onClick={() => setEditing(null)}>取消</button>
                    <button
                      type="button"
                      className="ds-btn ds-btn-primary"
                      disabled={!editing.body.trim() || busy}
                      onClick={() => void run(async () => {
                        await props.onEditMessage?.(thread.id, m.id, editing.body.trim());
                        setEditing(null);
                      })}
                    >
                      保存
                    </button>
                  </div>
                </div>
              ) : (
                <div className="ds-card-body-wrap">
                  <div
                    className={[
                      "ds-card-body",
                      longMsg && !msgExpanded && "ds-card-body-clamped",
                      longMsg && msgExpanded && "ds-card-body-scroll",
                    ].filter(Boolean).join(" ")}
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
                          if (next.has(m.id)) next.delete(m.id);
                          else next.add(m.id);
                          return next;
                        });
                      }}
                    >
                      {msgExpanded ? "收起 ▴" : `展开全部（${displayText.length} 字） ▾`}
                    </button>
                  )}
                  {suggestion && (
                    <button type="button" className="ds-btn" onClick={() => props.onReviewSuggestion?.(thread, suggestion.edit)}>
                      审阅这条建议
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {replyOpen && (
        <div className="ds-card-compose ds-float-compose">
          <textarea
            autoFocus
            value={replyText}
            placeholder="写下回复…"
            disabled={busy}
            onChange={(e) => setReplyText(e.target.value)}
            onKeyDown={(e) => {
              if (CommentDraftController.isComposing(e)) return;
              const action = CommentDraftController.keyAction(e, true);
              if (action === "submit" && replyText.trim()) {
                e.preventDefault();
                void submitReply();
              } else if (action === "cancel") {
                e.preventDefault();
                e.stopPropagation();
                setReplyOpen(false);
              }
            }}
          />
          <div className="ds-draft-actions">
            <span className="ds-draft-hint">Enter 发送 · Shift+Enter 换行 · ⌘. 取消</span>
            <span className="ds-spacer" />
            <button type="button" className="ds-btn" onClick={() => setReplyOpen(false)}>取消</button>
            <button type="button" className="ds-btn ds-btn-primary" disabled={!replyText.trim() || busy} onClick={() => void submitReply()}>
              发送
            </button>
          </div>
        </div>
      )}

      <div className="ds-card-actions ds-float-comment-actions">
        <button type="button" className="ds-btn" onClick={() => setReplyOpen((v) => !v)}>
          回复
        </button>
        <button
          type="button"
          className="ds-btn"
          disabled={busy}
          title={thread.status === "open" ? "标记为已解决并归档" : "恢复为待处理"}
          onClick={() =>
            void run(async () => {
              const nextStatus = thread.status === "open" ? "resolved" : "open";
              await props.onResolve(thread.id, nextStatus);
              if (nextStatus === "resolved") props.onClose();
            })
          }
        >
          {thread.status === "open" ? "解决" : "恢复"}
        </button>
        {props.onDeleteThread && (
          confirmDelete ? (
            <>
              <button
                type="button"
                className="ds-btn ds-btn-reject"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await props.onDeleteThread?.(thread.id);
                    props.onClose();
                  })
                }
              >
                确认删除
              </button>
              <button type="button" className="ds-btn" onClick={() => setConfirmDelete(false)}>
                取消
              </button>
            </>
          ) : (
            <button type="button" className="ds-btn" onClick={() => setConfirmDelete(true)}>
              删除
            </button>
          )
        )}
      </div>
    </div>
  );
}
