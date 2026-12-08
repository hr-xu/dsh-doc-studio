/**
 * Right-hand comment rail (Feishu/Notion style).
 *
 *  - cards align to the quoted text with a greedy anti-overlap layout;
 *  - a card shows the QUOTED TEXT first, then each message labelled「我」or the AI name;
 *  - own messages can be edited / deleted, a whole thread can be deleted and the
 *    deletion undone;「解决」collapses a thread and can be reopened;
 *  - checkboxes only appear in explicit multi-select mode; the main action
 *    「与 AI 讨论这 N 条」hands every open thread to the left-hand conversation;
 *  - a whole-document note can be written at any time.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AnchorY } from "../extensions/comments.js";
import { readSuggestion, type ThreadSuggestion } from "../thread-suggestion.js";
import { buildPointer } from "../pointer.js";
import { CommentDraftController, type PendingDraft } from "../comment-draft.js";
import type { CommentMessage, CommentThread, ComposerPointer, Mark } from "../types.js";
import { layoutRail } from "./rail-layout.js";

export interface CommentRailProps {
  threads: CommentThread[];
  /** Highlighter marks, appended to the「与 AI 讨论」pointer as style/protect signals. */
  marks?: readonly Mark[];
  anchors: ReadonlyMap<string, AnchorY>;
  activeId: string | null;
  /** Lines of the active thread, for the connector. */
  activeLines?: { from: number; to: number } | null;
  viewportHeight: number;
  workdir: string;
  file: string;
  author: string;
  onSelect(id: string | null): void;
  onReply(threadId: string, body: string): Promise<void> | void;
  onResolve(threadId: string, status: "open" | "resolved", note?: string): Promise<void> | void;
  /** Add a file-level note; return `false` to keep the draft open (the text is never lost). */
  onAddFileNote(body: string): Promise<boolean | void> | void;
  onCompose(pointer: ComposerPointer): void;
  /** Document revision handed to the AI (baselineHash) so it can check staleness. */
  revision?: string;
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
  onDraftSubmit?(): void;
  onDraftCancel?(): void;
  className?: string;
}

/** The focused "new comment" card: nothing is persisted until Enter with non-empty text. */
export function DraftCard(props: {
  draft: PendingDraft;
  text: string;
  submitting: boolean;
  error: string | null;
  top?: number;
  cardRef?(element: HTMLDivElement | null): void;
  onText(text: string): void;
  onSubmit(): void;
  onCancel(): void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, [props.draft.range.from]);
  const excerpt = props.draft.text.replace(/\s+/g, " ").slice(0, 120) + (props.draft.text.length > 120 ? "…" : "");
  return (
    <div className="ds-card ds-draft-card" ref={props.cardRef} style={props.top === undefined ? undefined : { top: props.top }} role="form" aria-label="新批注">
      <div className="ds-card-head">
        <span className="ds-card-author">新批注</span>
        <span className="ds-draft-excerpt" title={props.draft.text}>
          “{excerpt}”
        </span>
      </div>
      <textarea
        ref={ref}
        className="ds-draft-input"
        value={props.text}
        disabled={props.submitting}
        placeholder="写下你的批注…"
        rows={3}
        onChange={(e) => props.onText(e.target.value)}
        onKeyDown={(e) => {
          const action = CommentDraftController.keyAction(e, true);
          if (action === "submit") {
            e.preventDefault();
            props.onSubmit();
          } else if (action === "cancel") {
            e.preventDefault();
            e.stopPropagation();
            props.onCancel();
          }
        }}
      />
      {props.error && <div className="ds-draft-error">{props.error}</div>}
      <div className="ds-draft-actions">
        <span className="ds-draft-hint">Enter 提交 · Shift+Enter 换行 · Esc 取消</span>
        <span className="ds-spacer" />
        <button type="button" className="ds-btn" onClick={props.onCancel} disabled={props.submitting}>
          取消
        </button>
        <button type="button" className="ds-btn ds-btn-primary" disabled={props.submitting || props.text.trim().length === 0} onClick={props.onSubmit}>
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

/** 「我」for the current user's own messages, otherwise the author / AI name. */
function speakerOf(m: CommentMessage, author: string): string {
  if (m.role === "human") return m.author === author ? "我" : m.author || "我";
  return m.author || "AI";
}

export function CommentRail(props: CommentRailProps) {
  const { threads, anchors, activeId } = props;
  const [heights, setHeights] = useState<Map<string, number>>(new Map());
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [multiSelect, setMultiSelect] = useState(false);
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState<{ threadId: string; messageId: string; body: string } | null>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  /** Whole-document note: `fileDraftOpen` is separate from the text so no placeholder text is ever needed. */
  const [fileDraftOpen, setFileDraftOpen] = useState(false);
  const [fileDraft, setFileDraft] = useState("");
  const [fileDraftError, setFileDraftError] = useState<string | null>(null);
  const [undo, setUndo] = useState<{ thread: CommentThread; message?: CommentMessage; label: string } | null>(null);
  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const asideRef = useRef<HTMLElement | null>(null);
  const headRef = useRef<HTMLDivElement | null>(null);
  /** Document scroll position: cards travel with the text (anchorY − scrollTop). */
  const [scrollTop, setScroll] = useState(0);
  /** "anchored": cards next to their text; "all": an independently scrollable list. */
  const [mode, setMode] = useState<"anchored" | "all">("anchored");
  const [headHeight, setHeadHeight] = useState(40);
  const cardScrollRef = useRef<HTMLDivElement>(null);
  const narrow = props.className?.split(" ").includes("ds-rail-overlay") ?? false;
  const viewMode = narrow ? "all" : mode;

  // Capture only the active document scrollport. Also sample when the rail is
  // first opened on an already scrolled page, or the document mode changes.
  useLayoutEffect(() => {
    const host = asideRef.current?.parentElement;
    if (!host) return;
    const sync = () => {
      const port = Array.from(host.querySelectorAll<HTMLElement>(".ds-readonly-host, .cm-scroller")).find(el => el.getClientRects().length > 0);
      setScroll(port?.scrollTop ?? 0);
    };
    const onScroll = (event: Event) => {
      if (!(event.target instanceof HTMLElement) || !event.target.matches(".ds-readonly-host, .cm-scroller")) return;
      setScroll(event.target.scrollTop);
      if (viewMode === "anchored" && cardScrollRef.current) cardScrollRef.current.scrollTop = 0;
    };
    sync();
    const ro = new ResizeObserver(sync);
    host.querySelectorAll(".ds-editor-pane, .cm-scroller, .ds-readonly-host").forEach(port => ro.observe(port));
    host.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => { ro.disconnect(); host.removeEventListener("scroll", onScroll, true); };
  }, [props.file, viewMode]);

  useLayoutEffect(() => {
    const el = headRef.current;
    if (!el) return;
    const measure = () => setHeadHeight(el.getBoundingClientRect().height);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const orderedThreads = useMemo(
    () =>
      [...threads].sort((a, b) => {
        const rank = (t: CommentThread) => (t.orphaned ? 2 : t.scope === "file" ? 1 : 0);
        const dr = rank(a) - rank(b);
        if (dr !== 0) return dr;
        return (a.resolvedRange?.from ?? Number.MAX_SAFE_INTEGER) - (b.resolvedRange?.from ?? Number.MAX_SAFE_INTEGER);
      }),
    [threads],
  );
  const draftCardId = props.draft ? DRAFT_CARD_ID : null;
  const focusedId = draftCardId ?? activeId;
  const topBoundary = headHeight + 6;
  const draftAnchor = Math.max(topBoundary, Math.min((props.draftY ?? scrollTop + topBoundary) - scrollTop, props.viewportHeight)) + scrollTop;
  const layout = useMemo(() => {
    const items = orderedThreads.map((thread) => {
      const anchor = anchors.get(thread.id);
      return { id: thread.id, y: anchor?.y ?? null, above: anchor?.above ?? false };
    });
    if (draftCardId) items.push({ id: draftCardId, y: draftAnchor, above: false });
    return layoutRail({ items, heights, activeId: focusedId, viewportHeight: props.viewportHeight, scrollTop, minTop: topBoundary });
  }, [orderedThreads, anchors, heights, focusedId, props.viewportHeight, scrollTop, topBoundary, draftCardId, draftAnchor]);

  const shownThreads = viewMode === "all" ? orderedThreads : orderedThreads.filter((thread) => layout.visible.has(thread.id));
  const shownIds = JSON.stringify([draftCardId, ...shownThreads.map((thread) => thread.id)]);

  useLayoutEffect(() => {
    const cards = [...cardRefs.current];
    const measure = () => {
      const measured = cards.map(([id, el]) => [id, el.getBoundingClientRect().height] as const);
      setHeights((previous) => {
        if (measured.every(([id, height]) => previous.get(id) === height)) return previous;
        return new Map([...previous, ...measured]);
      });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    for (const [, card] of cards) observer.observe(card);
    return () => observer.disconnect();
  }, [shownIds, activeId, viewMode]);

  useEffect(() => {
    const card = focusedId ? cardRefs.current.get(focusedId) : undefined;
    const scroll = cardScrollRef.current;
    if (!card || !scroll) return;
    const top = card.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop;
    if (top < scroll.scrollTop || top + card.offsetHeight > scroll.scrollTop + scroll.clientHeight) {
      scroll.scrollTop = Math.max(0, top - 6);
    }
  }, [viewMode, focusedId]);

  const orphans = threads.filter((t) => t.orphaned);
  const openThreads = orderedThreads.filter((t) => t.status === "open");
  const selected = openThreads.filter((t) => checked.has(t.id));
  const target = multiSelect ? selected : openThreads;
  const activeOpenIndex = activeId ? openThreads.findIndex((t) => t.id === activeId) : -1;

  const stepOpen = (delta: -1 | 1) => {
    if (openThreads.length === 0) return;
    const nextIndex = activeOpenIndex < 0
      ? (delta > 0 ? 0 : openThreads.length - 1)
      : (activeOpenIndex + delta + openThreads.length) % openThreads.length;
    const next = openThreads[nextIndex];
    if (!next) return;
    if (!next.resolvedRange && viewMode !== "all") setMode("all");
    props.onSelect(next.id);
  };

  const run = async (key: string, fn: () => Promise<void> | void) => {
    setBusy(key);
    try {
      await fn();
    } catch {
      // The document owner displays the adapter error. Keep this draft open for retry.
    } finally {
      setBusy(null);
    }
  };
  const compose = (intent: "discuss" | "suggest" = "discuss") => {
    if (target.length === 0) return;
    const pointer = buildPointer({ workdir: props.workdir, file: props.file, threads: target, marks: props.marks, intent, revision: props.revision });
    if (intent === "suggest" && props.onSuggest) props.onSuggest(pointer);
    else props.onCompose(pointer);
    setChecked(new Set());
    setMultiSelect(false);
  };
  /** Whole-document note: sent only with non-empty text; a failure keeps the text in place for retry. */
  const submitFileNote = async () => {
    const body = fileDraft.trim();
    if (!body) return;
    setBusy("file-note");
    try {
      const result = await props.onAddFileNote(body);
      if (result === false) throw new Error("未能保存，请重试");
      setFileDraft("");
      setFileDraftError(null);
      setFileDraftOpen(false);
    } catch (e) {
      setFileDraftError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  const deleteThread = async (thread: CommentThread) => {
    setConfirmDelete(null);
    await run(`del-${thread.id}`, async () => {
      const removed = (await props.onDeleteThread?.(thread.id)) ?? null;
      if (removed) setUndo({ thread: removed, label: `已删除「${excerptOf(removed.anchor?.exact ?? "", 24)}」` });
    });
  };

  return (
    <aside
      ref={asideRef}
      className={["ds-rail", viewMode === "all" && "ds-rail-list", props.className].filter(Boolean).join(" ")}
      aria-label="批注"
      onKeyDown={(e) => {
        if (!e.altKey || e.metaKey || e.ctrlKey) return;
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag === "TEXTAREA" || tag === "INPUT") return;
        if (e.key === "]") { e.preventDefault(); stepOpen(1); }
        else if (e.key === "[") { e.preventDefault(); stepOpen(-1); }
      }}
    >
      <div className="ds-rail-scroll">
        <div className="ds-rail-header" ref={headRef}>
        <div className="ds-rail-head">
          {!narrow && <span className="ds-seg ds-rail-mode" role="tablist" aria-label="批注视图">
            <button type="button" role="tab" aria-selected={mode === "anchored"} className={mode === "anchored" ? "ds-on" : ""} onClick={() => setMode("anchored")} title="卡片贴在对应原文旁边">
              随文
            </button>
            <button type="button" role="tab" aria-selected={mode === "all"} className={mode === "all" ? "ds-on" : ""} onClick={() => setMode("all")} title="按顺序列出全部批注，可独立滚动">
              列表
            </button>
          </span>}
          {openThreads.length > 0 && (
            <span className="ds-rail-nav" role="group" aria-label="未解决批注导航">
              <button type="button" className="ds-btn ds-icon-btn" aria-label="上一条未解决批注" title="上一条未解决批注 (⌥[)" onClick={() => stepOpen(-1)}>
                ‹
              </button>
              <span className="ds-rail-nav-count">
                {activeOpenIndex >= 0 ? `${activeOpenIndex + 1}/${openThreads.length}` : `${openThreads.length}`}
              </span>
              <button type="button" className="ds-btn ds-icon-btn" aria-label="下一条未解决批注" title="下一条未解决批注 (⌥])" onClick={() => stepOpen(1)}>
                ›
              </button>
            </span>
          )}
          <span className="ds-spacer" />
          <button type="button" className="ds-btn" onClick={() => { setFileDraftOpen(true); setFileDraftError(null); }} aria-expanded={fileDraftOpen} title="对整篇文档写一条意见">
            整篇
          </button>
          {openThreads.length > 0 && !multiSelect && (
            <button type="button" className="ds-btn" onClick={() => setMultiSelect(true)} title="挑选几条再发给对话">
              多选
            </button>
          )}
          {multiSelect && (
            <button type="button" className="ds-btn ds-on" onClick={() => { setMultiSelect(false); setChecked(new Set()); }}>
              取消多选
            </button>
          )}
        </div>
        {undo && (
          <div className="ds-rail-orphans ds-undo" role="status">
            {undo.label}
            <button
              type="button"
              className="ds-btn"
              onClick={() =>
                void run("undo", async () => {
                  if (undo.message && props.onRestoreMessage) await props.onRestoreMessage(undo.thread, undo.message);
                  else await props.onRestoreThread?.(undo.thread);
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
        {orphans.length > 0 && (
          <div className="ds-rail-orphans" role="status">
            {orphans.length} 条批注找不到原文（原文可能已被改写）：
            {orphans.map((t) => (
              <button key={t.id} type="button" className="ds-btn" onClick={() => { setMode("all"); props.onSelect(t.id); }}>
                {excerptOf(t.anchor?.exact ?? "", 20)}
              </button>
            ))}
          </div>
        )}
        {fileDraftOpen && (
          <div className="ds-card-compose ds-file-note" role="form" aria-label="整篇批注">
            <textarea
              autoFocus
              aria-label="整篇批注内容"
              value={fileDraft}
              placeholder="对整篇文档的意见…"
              onChange={(e) => { setFileDraft(e.target.value); setFileDraftError(null); }}
              onKeyDown={(e) => {
                if (CommentDraftController.isComposing(e)) return;
                const action = CommentDraftController.keyAction(e, true);
                if (action === "submit" && fileDraft.trim()) {
                  e.preventDefault();
                  void submitFileNote();
                } else if (action === "cancel") {
                  e.preventDefault();
                  e.stopPropagation();
                  setFileDraftOpen(false);
                }
              }}
            />
            {fileDraftError && <div className="ds-draft-error" role="alert">{fileDraftError}</div>}
            <div className="ds-draft-actions">
              <span className="ds-draft-hint">Enter 提交 · Shift+Enter 换行 · Esc 取消</span>
              <span className="ds-spacer" />
              <button type="button" className="ds-btn" onClick={() => setFileDraftOpen(false)}>
                取消
              </button>
              <button type="button" className="ds-btn ds-btn-primary" disabled={!fileDraft.trim() || busy === "file-note"} onClick={() => void submitFileNote()}>
                {busy === "file-note" ? "发送中…" : "发送"}
              </button>
            </div>
          </div>
        )}
        {threads.length === 0 && !props.draft && !fileDraftOpen && <div className="ds-rail-empty">划选正文后点「批注」，卡片会贴着原文出现；也可以写一条整篇批注。</div>}
        </div>
        <div className="ds-rail-card-scroll" ref={cardScrollRef}>
          {viewMode === "all" ? (
            <div className="ds-rail-list-items">
              {renderDraft()}
              {shownThreads.map((thread) => renderCard(thread, undefined))}
            </div>
          ) : (
            <div className="ds-rail-cards" style={{ height: Math.max(0, layout.height - headHeight) }}>
              {renderDraft((layout.tops.get(DRAFT_CARD_ID) ?? topBoundary) - headHeight)}
              {shownThreads.map((thread) => renderCard(thread, layout.tops.get(thread.id)! - headHeight))}
            </div>
          )}
        </div>
        {(openThreads.length > 0 || multiSelect) && (
          <div className="ds-rail-footer" role="region" aria-label="批注操作">
            {multiSelect && (
              <div className="ds-rail-footer-select">
                <span>已选 {selected.length} / {openThreads.length} 条</span>
                <button type="button" className="ds-btn" onClick={() => setChecked(new Set(openThreads.map((t) => t.id)))}>
                  全选
                </button>
              </div>
            )}
            <div className="ds-rail-footer-actions">
              <button
                type="button"
                className="ds-btn"
                disabled={target.length === 0}
                onClick={() => compose("suggest")}
                title={multiSelect ? "让 AI 根据勾选的批注生成逐处可审的修改建议" : "让 AI 根据全部待处理批注生成修改建议"}
              >
                修改建议
              </button>
              <button
                type="button"
                className="ds-btn ds-btn-primary"
                disabled={target.length === 0}
                onClick={() => compose("discuss")}
                title={multiSelect ? "把勾选的批注发给左侧对话" : "把全部待处理批注发给左侧对话"}
              >
                与 AI 讨论{multiSelect ? `这 ${selected.length} 条` : `这 ${openThreads.length} 条`}
              </button>
            </div>
          </div>
        )}
      </div>
    </aside>
  );

  function renderDraft(top?: number) {
    if (!props.draft) return null;
    return (
      <DraftCard
        draft={props.draft}
        text={props.draftDraftText ?? ""}
        submitting={props.draftSubmitting ?? false}
        error={props.draftError ?? null}
        top={top}
        cardRef={(el) => {
          if (el) cardRefs.current.set(DRAFT_CARD_ID, el);
          else cardRefs.current.delete(DRAFT_CARD_ID);
        }}
        onText={(text) => props.onDraftText?.(text)}
        onSubmit={() => props.onDraftSubmit?.()}
        onCancel={() => props.onDraftCancel?.()}
      />
    );
  }

  function renderCard(thread: CommentThread, top: number | undefined) {
    const isActive = thread.id === activeId;
    const summary = excerptOf(thread.messages[0]?.body ?? "") || excerptOf(thread.anchor?.exact ?? "") || "批注";
    const location = thread.scope === "file" ? "整篇" : thread.resolvedRange ? `第 ${thread.resolvedRange.startLine} 行` : "原文已变化";
    const isFile = thread.scope === "file";
    const hasDraft = (replyDrafts[thread.id]?.trim().length ?? 0) > 0;
    const msgCount = thread.messages.length;
    return (
      <div
        key={thread.id}
        ref={(el) => {
          if (el) cardRefs.current.set(thread.id, el);
          else cardRefs.current.delete(thread.id);
        }}
        style={top === undefined ? undefined : { top }}
        className={["ds-card", viewMode === "all" && "ds-card-list", isActive ? "ds-card-active" : "ds-card-compact", thread.status === "resolved" && "ds-card-resolved", thread.orphaned && "ds-card-orphan"]
          .filter(Boolean)
          .join(" ")}
        data-thread={thread.id}
      >
        <div className="ds-card-summary-row">
          {multiSelect && thread.status === "open" && !thread.orphaned && (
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
                {thread.status === "resolved" && <span className="ds-card-badge">已解决</span>}
                <span className="ds-spacer" />
              </>
            ) : (
              <>
                <span className="ds-card-summary-text">{summary}</span>
                {hasDraft && <span className="ds-card-badge ds-card-badge-draft" title="有未发送的回复草稿">草稿</span>}
                {msgCount > 1 && <span className="ds-card-badge" title={`共 ${msgCount} 条讨论`}>{msgCount}</span>}
              </>
            )}
            <span className="ds-card-summary-chevron" aria-hidden="true">{isActive ? "▴" : "›"}</span>
          </button>
        </div>
        {isActive && (
          <div className="ds-card-detail">
            <div className="ds-card-quote" title={thread.anchor?.exact}>
              {isFile ? "针对整篇文档" : `“${excerptOf(thread.anchor?.exact ?? "", 90)}”`}
            </div>
            {thread.messages.map((m) => {
              const mine = m.role === "human" && m.author === props.author;
              const key = `${thread.id}:${m.id}`;
              const suggestion = m.role === "agent" && props.onReviewSuggestion ? readSuggestion(m.body) : null;
              const isEditing = editing?.threadId === thread.id && editing.messageId === m.id;
              return (
                <div key={m.id} className={`ds-card-msg ${mine ? "ds-card-mine" : ""}`}>
                  <div className="ds-card-msg-head">
                    <span className={`ds-card-speaker ${m.role === "agent" ? "ds-card-agent" : ""}`}>{speakerOf(m, props.author)}</span>
                    <span className="ds-card-time">{fmtTime(m.createdAt)}</span>
                    {mine && props.onEditMessage && (
                      <span className="ds-card-menu">
                        <button type="button" className="ds-btn ds-icon-btn" aria-label="消息菜单" onClick={(e) => { e.stopPropagation(); setMenuFor(menuFor === key ? null : key); }}>
                          …
                        </button>
                        {menuFor === key && (
                          <span className="ds-card-menu-pop">
                            <button
                              type="button"
                              className="ds-btn"
                              onClick={() => {
                                setEditing({ threadId: thread.id, messageId: m.id, body: m.body });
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
                                void run(`delm-${m.id}`, async () => {
                                  const removed = (await props.onDeleteMessage?.(thread.id, m.id)) ?? null;
                                  if (removed && "thread" in removed) setUndo({ thread: removed.thread, label: `已删除「${excerptOf(removed.thread.anchor?.exact ?? "", 24)}」及其讨论` });
                                  else if (removed && "message" in removed) setUndo({ thread, message: removed.message, label: `已删除一条消息` });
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
                    <div className="ds-card-compose">
                      <textarea autoFocus value={editing.body} onChange={(e) => setEditing({ ...editing!, body: e.target.value })} />
                      <button
                        type="button"
                        className="ds-btn ds-btn-primary"
                        disabled={!editing.body.trim()}
                        onClick={() => void run(`edit-${m.id}`, async () => { await props.onEditMessage?.(thread.id, m.id, editing!.body.trim()); setEditing(null); })}
                      >
                        保存
                      </button>
                      <button type="button" className="ds-btn" onClick={() => setEditing(null)}>
                        取消
                      </button>
                    </div>
                  ) : (
                    <div className="ds-card-body">{suggestion ? suggestion.text : m.body}
                       {suggestion && <button type="button" className="ds-btn" onClick={() => props.onReviewSuggestion?.(thread, suggestion.edit)}>审阅这条建议</button>}
                     </div>
                  )}
                </div>
              );
            })}
            <div className="ds-card-actions">
              <button
                type="button"
                className="ds-btn"
                onClick={() => {
                  setReplyDrafts((d) => ({ ...d, [thread.id]: d[thread.id] ?? "" }));
                }}
              >
                回复
              </button>
              <button
                type="button"
                className="ds-btn"
                disabled={busy === thread.id}
                onClick={() =>
                  void run(thread.id, async () => {
                    const nextStatus = thread.status === "open" ? "resolved" : "open";
                    await props.onResolve(thread.id, nextStatus);
                    if (nextStatus === "resolved" && isActive) {
                      const remaining = openThreads.filter((t) => t.id !== thread.id);
                      const next = remaining[Math.min(Math.max(0, activeOpenIndex), remaining.length - 1)] ?? null;
                      props.onSelect(next?.id ?? null);
                    }
                  })
                }
              >
                {thread.status === "open" ? "解决" : "重开"}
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
            {replyDrafts[thread.id] !== undefined && (
              <div className="ds-card-compose">
                <textarea
                  autoFocus
                  value={replyDrafts[thread.id]}
                  placeholder="回复…"
                  onChange={(e) => setReplyDrafts((d) => ({ ...d, [thread.id]: e.target.value }))}
                  onKeyDown={(e) => {
                    const action = CommentDraftController.keyAction(e, true);
                    if (action === "submit") {
                      e.preventDefault();
                      const body = replyDrafts[thread.id]?.trim();
                      if (!body) return;
                      void run(`${thread.id}:reply`, async () => {
                        await props.onReply(thread.id, body);
                        setReplyDrafts((d) => {
                          const next = { ...d };
                          delete next[thread.id];
                          return next;
                        });
                      });
                    } else if (action === "cancel") {
                      e.stopPropagation();
                      setReplyDrafts((d) => {
                        const next = { ...d };
                        delete next[thread.id];
                        return next;
                      });
                    }
                  }}
                />
                <button
                  type="button"
                  className="ds-btn ds-btn-primary"
                  disabled={!replyDrafts[thread.id]?.trim()}
                  onClick={() => {
                    const body = replyDrafts[thread.id]?.trim();
                    if (!body) return;
                    void run(`${thread.id}:reply`, async () => {
                      await props.onReply(thread.id, body);
                      setReplyDrafts((d) => {
                        const next = { ...d };
                        delete next[thread.id];
                        return next;
                      });
                    });
                  }}
                >
                  发送
                </button>
                <button
                  type="button"
                  className="ds-btn"
                  onClick={() =>
                    setReplyDrafts((d) => {
                      const next = { ...d };
                      delete next[thread.id];
                      return next;
                    })
                  }
                >
                  收起
                </button>
              </div>
            )}
           </div>
        )}
      </div>
    );
  }
}
