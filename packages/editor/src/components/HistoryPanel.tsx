/**
 * HistoryPanel — right-rail local version history timeline (Overleaf / Notion style).
 * Shares the right-rail slot with CommentRail so the editor width stays uncluttered.
 */
import { useMemo, useState } from "react";
import type { SnapshotEntry, SnapshotReason } from "../types.js";

export interface HistoryPanelProps {
  snapshots: SnapshotEntry[];
  loading: boolean;
  busy: boolean;
  error: string | null;
  activeSnapshotId: string | null;
  currentBaselineHash: string;
  /** Number of `.tex` files in the current LaTeX project (> 1 enables project-level milestone toggle). */
  texProjectFileCount?: number;
  onSelect: (snapshot: SnapshotEntry) => void;
  onCreateMilestone: (label: string, includeTexProject: boolean) => Promise<void>;
  onTogglePin: (snapshot: SnapshotEntry) => Promise<void>;
  onRenameLabel: (snapshot: SnapshotEntry, label: string | null) => Promise<void>;
  onSendDiff?: (snapshot: SnapshotEntry) => Promise<void>;
  onDistillPreferences?: () => void;
  onRefresh: () => void;
  onClose: () => void;
  dockPinned?: boolean;
  canDockPin?: boolean;
  onToggleDockPin?: () => void;
  className?: string;
}

const REASON_LABELS: Record<SnapshotReason, string> = {
  initial: "初始版本",
  pre_external: "外部改写前",
  external: "外部变更",
  sync_resolved: "审阅已接受",
  ai_edit: "⌘K 改写",
  manual: "手动编辑",
  pre_restore: "恢复前备份",
  milestone: "里程碑",
};

function reasonBadgeClass(reason: SnapshotReason, pinned?: boolean): string {
  if (pinned || reason === "milestone") return "ds-hist-badge ds-hist-badge-milestone";
  if (reason === "pre_external" || reason === "external") return "ds-hist-badge ds-hist-badge-external";
  if (reason === "ai_edit") return "ds-hist-badge ds-hist-badge-ai";
  if (reason === "pre_restore") return "ds-hist-badge ds-hist-badge-restore";
  return "ds-hist-badge";
}

function formatClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function formatRelative(iso: string): string {
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return "刚刚";
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return "刚刚";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const days = Math.floor(hr / 24);
  return `${days} 天前`;
}

function dayGroupLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "较早";
  const now = new Date();
  const startOf = (t: Date) => new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime();
  const diffDays = Math.round((startOf(now) - startOf(d)) / 86_400_000);
  if (diffDays === 0) return "今天";
  if (diffDays === 1) return "昨天";
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function HistoryPanel({
  snapshots,
  loading,
  busy,
  error,
  activeSnapshotId,
  currentBaselineHash,
  texProjectFileCount = 0,
  onSelect,
  onCreateMilestone,
  onTogglePin,
  onRenameLabel,
  onSendDiff,
  onDistillPreferences,
  onRefresh,
  onClose,
  dockPinned = false,
  canDockPin = false,
  onToggleDockPin,
  className = "",
}: HistoryPanelProps) {
  const [filter, setFilter] = useState<"all" | "milestones">("all");
  const [creating, setCreating] = useState(false);
  const [newLabel, setNewLabel] = useState("");
  const [includeProject, setIncludeProject] = useState(true);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");

  const milestoneCount = useMemo(() => snapshots.filter((s) => s.pinned).length, [snapshots]);
  const visible = useMemo(
    () => (filter === "milestones" ? snapshots.filter((s) => s.pinned) : snapshots),
    [snapshots, filter],
  );

  const groups = useMemo(() => {
    const out: Array<{ day: string; items: SnapshotEntry[] }> = [];
    for (const snap of visible) {
      const day = dayGroupLabel(snap.createdAt);
      const last = out[out.length - 1];
      if (last && last.day === day) last.items.push(snap);
      else out.push({ day, items: [snap] });
    }
    return out;
  }, [visible]);

  const submitMilestone = async () => {
    const clean = newLabel.trim();
    if (!clean || busy) return;
    await onCreateMilestone(clean, texProjectFileCount > 1 && includeProject);
    setNewLabel("");
    setCreating(false);
  };

  const commitRename = async (snap: SnapshotEntry) => {
    const clean = renameText.trim();
    setRenamingId(null);
    await onRenameLabel(snap, clean || null);
  };

  return (
    <aside className={`ds-rail ds-history-panel${className ? ` ${className}` : ""}`} aria-label="版本历史">
      <div className="ds-rail-head">
        <span className="ds-rail-title">版本历史</span>
        <span className="ds-spacer" />
        <button
          type="button"
          className="ds-btn"
          disabled={busy}
          onClick={() => setCreating((v) => !v)}
          title="将当前版本标为永久保留的命名里程碑"
        >
          + 里程碑
        </button>
        <button type="button" className="ds-btn ds-icon-btn" onClick={onRefresh} title="刷新历史列表" aria-label="刷新历史列表">
          ↻
        </button>
        {canDockPin && onToggleDockPin && (
          <button
            type="button"
            className={`ds-btn ds-icon-btn${dockPinned ? " ds-on" : ""}`}
            onClick={onToggleDockPin}
            title={dockPinned ? "取消固定（恢复浮层自动收起）" : "固定到右侧（宽屏常驻）"}
            aria-label={dockPinned ? "取消固定版本历史栏" : "固定版本历史栏"}
            aria-pressed={dockPinned}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill={dockPinned ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M5.5 2.5h5l-.8 3.6 2 2v1H4.3v-1l2-2-.8-3.6z" />
              <line x1="8" y1="9.1" x2="8" y2="13.8" />
            </svg>
          </button>
        )}
        <button type="button" className="ds-btn ds-icon-btn" onClick={onClose} title="收起版本历史" aria-label="收起版本历史">
          ✕
        </button>
      </div>

      {creating && (
        <div className="ds-hist-composer">
          <input
            type="text"
            className="ds-hist-input"
            placeholder="输入里程碑名称（如：投稿初稿 / 发导师前）"
            value={newLabel}
            maxLength={120}
            autoFocus
            onChange={(e) => setNewLabel(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) void submitMilestone();
              else if (e.key === "Escape") setCreating(false);
            }}
          />
          {texProjectFileCount > 1 && (
            <label className="ds-hist-check">
              <input type="checkbox" checked={includeProject} onChange={(e) => setIncludeProject(e.target.checked)} />
              <span>包含整个 LaTeX 论文项目（全部 {texProjectFileCount} 个 .tex 文件）</span>
            </label>
          )}
          <div className="ds-hist-composer-actions">
            <button type="button" className="ds-btn ds-btn-primary" disabled={!newLabel.trim() || busy} onClick={() => void submitMilestone()}>
              保存里程碑
            </button>
            <button type="button" className="ds-btn" onClick={() => setCreating(false)}>
              取消
            </button>
          </div>
        </div>
      )}

      <div className="ds-hist-tabs" role="tablist" aria-label="筛选历史快照">
        <button
          type="button"
          role="tab"
          aria-selected={filter === "all"}
          className={`ds-hist-tab${filter === "all" ? " ds-on" : ""}`}
          onClick={() => setFilter("all")}
        >
          全部 ({snapshots.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={filter === "milestones"}
          className={`ds-hist-tab${filter === "milestones" ? " ds-on" : ""}`}
          onClick={() => setFilter("milestones")}
        >
          ★ 里程碑 ({milestoneCount})
        </button>
      </div>

      {error && (
        <div className="ds-hist-error" role="alert">
          {error}
        </div>
      )}

      <div className="ds-hist-list">
        {loading && snapshots.length === 0 ? (
          <div className="ds-hist-empty">正在读取版本历史…</div>
        ) : groups.length === 0 ? (
          <div className="ds-hist-empty">
            {filter === "milestones"
              ? "还没有标记里程碑。点击右上角「+ 里程碑」可将关键节点永久保存。"
              : "暂无历史快照。保存文档或接受外部改动时会自动留档。"}
          </div>
        ) : (
          groups.map((group) => (
            <div key={group.day} className="ds-hist-group">
              <div className="ds-hist-day">{group.day}</div>
              {group.items.map((snap) => {
                const isActive = snap.id === activeSnapshotId;
                const isCurrent = snap.contentHash === currentBaselineHash;
                const isRenaming = renamingId === snap.id;
                return (
                  <div
                    key={snap.id}
                    className={`ds-hist-item${isActive ? " ds-hist-item-active" : ""}${snap.pinned ? " ds-hist-item-pinned" : ""}`}
                    role="button"
                    tabIndex={0}
                    data-snapshot-id={snap.id}
                    onClick={() => {
                      if (!isRenaming) onSelect(snap);
                    }}
                    onKeyDown={(e) => {
                      if (!isRenaming && (e.key === "Enter" || e.key === " ")) {
                        e.preventDefault();
                        onSelect(snap);
                      }
                    }}
                  >
                    <div className="ds-hist-item-top">
                      <span className="ds-hist-time" title={new Date(snap.createdAt).toLocaleString()}>
                        {formatClock(snap.createdAt)}
                      </span>
                      <span className="ds-hist-rel">{formatRelative(snap.createdAt)}</span>
                      <span className="ds-spacer" />
                      {isCurrent && <span className="ds-hist-current">当前</span>}
                      <button
                        type="button"
                        className={`ds-hist-star${snap.pinned ? " ds-on" : ""}`}
                        title={snap.pinned ? "取消里程碑置顶" : "标为里程碑（永久保留）"}
                        aria-label={snap.pinned ? "取消里程碑" : "标为里程碑"}
                        onClick={(e) => {
                          e.stopPropagation();
                          void onTogglePin(snap);
                        }}
                      >
                        {snap.pinned ? "★" : "☆"}
                      </button>
                    </div>

                    <div className="ds-hist-item-meta">
                      <span className={reasonBadgeClass(snap.reason, snap.pinned)}>
                        {snap.groupId ? "项目里程碑" : REASON_LABELS[snap.reason] ?? snap.reason}
                      </span>
                      {(snap.addedLines > 0 || snap.removedLines > 0) && (
                        <span className="ds-hist-stats" title={`相对上一版：+${snap.addedLines} 行 / -${snap.removedLines} 行`}>
                          {snap.addedLines > 0 && <span className="ds-hist-add">+{snap.addedLines}</span>}
                          {snap.removedLines > 0 && <span className="ds-hist-del">-{snap.removedLines}</span>}
                        </span>
                      )}
                      <span className="ds-spacer" />
                      {!isRenaming && !isCurrent && onSendDiff && (
                        <button
                          type="button"
                          className="ds-hist-rename-btn"
                          title="将此版本到当前正文的精简手改 Diff 发给 AI 参考"
                          onClick={(e) => {
                            e.stopPropagation();
                            void onSendDiff(snap);
                          }}
                        >
                          发差异
                        </button>
                      )}
                      {!isRenaming && (
                        <button
                          type="button"
                          className="ds-hist-rename-btn"
                          title="编辑备注"
                          onClick={(e) => {
                            e.stopPropagation();
                            setRenamingId(snap.id);
                            setRenameText(snap.label ?? "");
                          }}
                        >
                          {snap.label ? "改名" : "备注"}
                        </button>
                      )}
                    </div>

                    {isRenaming ? (
                      <div className="ds-hist-rename-row" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="text"
                          className="ds-hist-input"
                          value={renameText}
                          maxLength={120}
                          autoFocus
                          placeholder="留空则清除备注"
                          onChange={(e) => setRenameText(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !e.nativeEvent.isComposing) void commitRename(snap);
                            else if (e.key === "Escape") setRenamingId(null);
                          }}
                        />
                        <button type="button" className="ds-btn" onClick={() => void commitRename(snap)}>
                          确定
                        </button>
                      </div>
                    ) : (
                      snap.label && <div className="ds-hist-label">{snap.label}</div>
                    )}
                  </div>
                );
              })}
            </div>
          ))
        )}
      </div>

      <div className="ds-hist-foot">
        <div>点击任意版本可在左侧红绿对比并整篇回滚或逐块捞回。本地快照随项目存于 <code>.ds-comments/.history/</code>。</div>
        {onDistillPreferences && (
          <button
            type="button"
            className="ds-btn ds-hist-distill-btn"
            disabled={busy}
            onClick={onDistillPreferences}
            title="让 AI 批量分析近期「AI 原稿 → 人类手改」的差异对子与佳作/AI味标记，提炼个人写作偏好规范"
          >
            总结我的改稿偏好
          </button>
        )}
      </div>
    </aside>
  );
}
