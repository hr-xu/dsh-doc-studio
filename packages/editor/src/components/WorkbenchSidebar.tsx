/**
 * WorkbenchSidebar — unified vertical file navigator, explicit Watchlist manager & PR-style review queue.
 *
 * Two presentation variants sharing one mental model:
 *  - `drawer`: floating (or wide-screen pinned) left vertical rail inside a document tab;
 *    click switches in-place (reusing one CM6 instance), ⌘/Ctrl+click opens a new DSH tab.
 *  - `page`: full-pane Doc Studio Workbench when opened via `+ → Doc Studio` without a file address.
 *
 * Visual rules: zero emojis — pure color status dots, monochrome linear SVGs, DSH theme tokens.
 */
import { useEffect, useMemo, useState } from "react";
import type { ComposerPointer, WatchedItemStatus, WatchlistState } from "../types.js";

export interface WorkbenchSidebarProps {
  variant: "drawer" | "page";
  workdir: string;
  currentFile: string | null;
  files: string[];
  filesLoading: boolean;
  watchlist: WatchlistState | null;
  watchlistLoading: boolean;
  watchlistError: string | null;
  watchlistCorrupted?: boolean;
  onRecoverCorrupted?: () => Promise<void> | void;
  /** Whether the drawer is pinned (docked) on wide screens. */
  pinned?: boolean;
  canPin?: boolean;
  onTogglePin?: () => void;
  onClose?: () => void;
  onRefresh: () => void;
  onSelectFile: (file: string) => void;
  onOpenInNewTab?: (file: string) => void;
  onAddFile: (file: string) => Promise<void> | void;
  onRemoveFile: (file: string) => Promise<void> | void;
  onAddDir: (dir: string) => Promise<void> | void;
  onRemoveDir: (dir: string) => Promise<void> | void;
  onResetBaseline: (files?: string[]) => Promise<void> | void;
  onClearClean: () => Promise<void> | void;
  onSendMultiFileToAi?: (pointer: ComposerPointer) => void;
  className?: string;
}

export interface TreeDirNode {
  kind: "dir";
  name: string;
  path: string;
  children: Array<TreeDirNode | TreeFileNode>;
  fileCount: number;
}

export interface TreeFileNode {
  kind: "file";
  name: string;
  path: string;
}

export function sortWatchedItems(items: readonly WatchedItemStatus[]): WatchedItemStatus[] {
  const rank = (item: WatchedItemStatus): number => {
    if (!item.exists) return 6;
    if (item.hasConflict) return 0;
    if (item.hasExternalDiff) return 1;
    if (item.isNew) return 2;
    if (item.openCommentCount > 0 || item.actionableMarkCount > 0) return 3;
    if (item.aiHandledCount > 0) return 4;
    return 5;
  };
  return [...items].sort((a, b) => {
    const dr = rank(a) - rank(b);
    if (dr !== 0) return dr;
    return a.file.localeCompare(b.file);
  });
}

export function buildFileTree(files: readonly string[]): TreeDirNode {
  const root: TreeDirNode = { kind: "dir", name: "", path: "", children: [], fileCount: 0 };
  const dirMap = new Map<string, TreeDirNode>([["", root]]);

  for (const raw of files) {
    const clean = raw.replace(/^\/+/, "");
    if (!clean) continue;
    const parts = clean.split("/");
    let curPath = "";
    let parent = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]!;
      curPath = curPath ? `${curPath}/${seg}` : seg;
      let node = dirMap.get(curPath);
      if (!node) {
        node = { kind: "dir", name: seg, path: curPath, children: [], fileCount: 0 };
        dirMap.set(curPath, node);
        parent.children.push(node);
      }
      parent = node;
    }
    const fileName = parts[parts.length - 1]!;
    parent.children.push({ kind: "file", name: fileName, path: clean });
  }

  const finalize = (node: TreeDirNode): number => {
    let count = 0;
    for (const child of node.children) {
      if (child.kind === "dir") count += finalize(child);
      else count += 1;
    }
    node.children.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    node.fileCount = count;
    return count;
  };
  finalize(root);
  return root;
}

export function buildMultiFilePointer(workdir: string, items: readonly WatchedItemStatus[]): ComposerPointer | null {
  const actionable = items.filter((item) => item.exists && (item.openCommentCount > 0 || item.actionableMarkCount > 0));
  if (actionable.length === 0) return null;
  const totalComments = actionable.reduce((acc, i) => acc + i.openCommentCount, 0);
  const totalMarks = actionable.reduce((acc, i) => acc + i.actionableMarkCount, 0);
  const lines = actionable.map((item) => {
    const parts: string[] = [];
    if (item.openCommentCount > 0) parts.push(`${item.openCommentCount} 条未解决批注`);
    if (item.actionableMarkCount > 0) parts.push(`${item.actionableMarkCount} 处待改标记`);
    return `- \`${item.file}\`（${parts.join(" · ")}）`;
  });
  const text = [
    `请依次处理以下 ${actionable.length} 份文档中的审阅批注与待改标记：`,
    ...(workdir && !workdir.startsWith("playground:") ? [`工作目录：\`${workdir}\``] : []),
    "",
    ...lines,
    "",
    "请对每份文档分别调用 `comments_list` 与 `marks_list` 查看具体意见与风格参考（保留「保留」标记、遵循「佳作」风格、改写「AI 味重 / 需重写」处），直接在原文件上修改，并在对应批注下回复说明改动（不要替用户把批注标为 resolved）。",
  ].join("\n");
  const detailParts: string[] = [];
  if (totalComments > 0) detailParts.push(`${totalComments} 条批注`);
  if (totalMarks > 0) detailParts.push(`${totalMarks} 处待改`);
  return {
    text,
    summary: {
      label: `批量审阅 (${actionable.length} 份文档)`,
      title: actionable.slice(0, 2).map((i) => baseName(i.file)).join("、") + (actionable.length > 2 ? ` 等 ${actionable.length} 份` : ""),
      detail: detailParts.join(" · "),
      body: lines.slice(0, 4).join("\n"),
    },
  };
}

function baseName(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(idx + 1) : path;
}

function dirOf(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(0, idx) : "";
}

/** Monochrome linear eye/watch icon. */
export function WatchIcon({ active }: { active: boolean }) {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M1.8 8s2.4-4 6.2-4 6.2 4 6.2 4-2.4 4-6.2 4-6.2-4-6.2-4z" />
      <circle cx="8" cy="8" r="1.9" fill={active ? "currentColor" : "none"} />
    </svg>
  );
}

/** Monochrome sidebar toggle icon. */
export function SidebarIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="11" rx="2" />
      <line x1="6" y1="2.5" x2="6" y2="13.5" />
    </svg>
  );
}

function PinIcon({ pinned }: { pinned: boolean }) {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill={pinned ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5.5 2.5h5l-.8 3.6 2 2v1H4.3v-1l2-2-.8-3.6z" />
      <line x1="8" y1="9.1" x2="8" y2="13.8" />
    </svg>
  );
}

function NewTabIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6.5 3.5H3.5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-3" />
      <path d="M9.5 2.5h4v4" />
      <line x1="13.5" y1="2.5" x2="7.5" y2="8.5" />
    </svg>
  );
}

function FolderIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 4.5a1 1 0 0 1 1-1h3.2l1.3 1.4H13a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-7.4z" />
    </svg>
  );
}

function statusDotClass(item: WatchedItemStatus): string {
  if (!item.exists) return "ds-wb-dot ds-wb-dot-missing";
  if (item.hasConflict) return "ds-wb-dot ds-wb-dot-conflict";
  if (item.hasExternalDiff) return "ds-wb-dot ds-wb-dot-diff";
  if (item.isNew) return "ds-wb-dot ds-wb-dot-new";
  if (item.openCommentCount > 0 || item.actionableMarkCount > 0) return "ds-wb-dot ds-wb-dot-comment";
  if (item.aiHandledCount > 0) return "ds-wb-dot ds-wb-dot-handled";
  return "ds-wb-dot ds-wb-dot-clean";
}

function statusTitle(item: WatchedItemStatus): string {
  if (!item.exists) return "文件已移出或删除";
  const parts: string[] = [];
  if (item.hasConflict) parts.push("存在编辑冲突");
  else if (item.hasExternalDiff) parts.push("有外部改动待审");
  if (item.isNew) parts.push("追踪目录内新增文档");
  if (item.openCommentCount > 0) parts.push(`${item.openCommentCount} 条未解决批注`);
  if (item.actionableMarkCount > 0) parts.push(`${item.actionableMarkCount} 处待改标记`);
  if (item.aiHandledCount > 0) parts.push(`${item.aiHandledCount} 条 AI 已回复待归档`);
  if (parts.length === 0) parts.push("追踪中 · 暂无待处理改动");
  if (item.source === "dir") parts.push(`来自目录追踪：${item.sourceDir || "工作区根目录"}`);
  return parts.join(" · ");
}

export function WorkbenchSidebar({
  variant,
  workdir,
  currentFile,
  files,
  filesLoading,
  watchlist,
  watchlistLoading,
  watchlistError,
  watchlistCorrupted = false,
  onRecoverCorrupted,
  pinned = false,
  canPin = false,
  onTogglePin,
  onClose,
  onRefresh,
  onSelectFile,
  onOpenInNewTab,
  onAddFile,
  onRemoveFile,
  onAddDir,
  onRemoveDir,
  onResetBaseline,
  onClearClean,
  onSendMultiFileToAi,
  className = "",
}: WorkbenchSidebarProps) {
  const [query, setQuery] = useState("");
  const [watchOpen, setWatchOpen] = useState(true);
  const [treeOpen, setTreeOpen] = useState(true);
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set([""]));
  const [autoExpandedOnce, setAutoExpandedOnce] = useState(false);
  const [busyAction, setBusyAction] = useState(false);

  const normalizedQuery = query.trim().toLowerCase();

  const watchedByFile = useMemo(() => {
    const map = new Map<string, WatchedItemStatus>();
    for (const item of watchlist?.items ?? []) map.set(item.file, item);
    return map;
  }, [watchlist]);

  const watchedDirSet = useMemo(() => new Set(watchlist?.manifest.dirs ?? []), [watchlist]);

  const sortedWatched = useMemo(() => {
    const all = sortWatchedItems(watchlist?.items ?? []);
    if (!normalizedQuery) return all;
    return all.filter((item) => item.file.toLowerCase().includes(normalizedQuery));
  }, [watchlist, normalizedQuery]);

  const filteredFiles = useMemo(() => {
    if (!normalizedQuery) return files;
    return files.filter((f) => f.toLowerCase().includes(normalizedQuery));
  }, [files, normalizedQuery]);

  const tree = useMemo(() => buildFileTree(filteredFiles), [filteredFiles]);

  // Auto-expand top-level folders on initial load when the workspace is compact (<= 5 folders).
  useEffect(() => {
    if (autoExpandedOnce || files.length === 0) return;
    const topDirs = tree.children.filter((c): c is TreeDirNode => c.kind === "dir");
    if (topDirs.length > 0 && topDirs.length <= 5) {
      setExpandedDirs((prev) => {
        const next = new Set(prev);
        for (const d of topDirs) next.add(d.path);
        return next;
      });
    }
    setAutoExpandedOnce(true);
  }, [autoExpandedOnce, files.length, tree]);

  // Auto-expand ancestor directories of the currently opened file so it's easy to spot.
  useEffect(() => {
    if (!currentFile) return;
    const parts = currentFile.split("/");
    if (parts.length <= 1) return;
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      let cur = "";
      for (let i = 0; i < parts.length - 1; i++) {
        cur = cur ? `${cur}/${parts[i]}` : parts[i]!;
        next.add(cur);
      }
      return next;
    });
  }, [currentFile]);

  const diffItems = useMemo(
    () => (watchlist?.items ?? []).filter((i) => i.exists && (i.hasExternalDiff || i.hasConflict || i.isNew)),
    [watchlist],
  );
  const multiPointer = useMemo(
    () => buildMultiFilePointer(workdir, watchlist?.items ?? []),
    [workdir, watchlist],
  );
  const cleanSingleCount = useMemo(() => {
    const explicit = new Set(watchlist?.manifest.files ?? []);
    let n = 0;
    for (const item of watchlist?.items ?? []) {
      if (!explicit.has(item.file)) continue;
      if (
        !item.hasExternalDiff &&
        !item.hasConflict &&
        !item.isNew &&
        item.openCommentCount === 0 &&
        item.aiHandledCount === 0 &&
        item.actionableMarkCount === 0
      ) {
        n += 1;
      }
    }
    return n;
  }, [watchlist]);

  const runAction = async (fn: () => Promise<void> | void) => {
    if (busyAction) return;
    setBusyAction(true);
    try {
      await fn();
    } finally {
      setBusyAction(false);
    }
  };

  const handleFileClick = (event: React.MouseEvent, file: string) => {
    if ((event.metaKey || event.ctrlKey) && onOpenInNewTab) {
      event.preventDefault();
      onOpenInNewTab(file);
      return;
    }
    onSelectFile(file);
  };

  const toggleDirExpand = (path: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const isCoveredByWatchedDir = (path: string): boolean => {
    for (const d of watchedDirSet) {
      if (d === "" || path === d || path.startsWith(`${d}/`)) return true;
    }
    return false;
  };

  const renderTreeNodes = (nodes: ReadonlyArray<TreeDirNode | TreeFileNode>, depth: number) =>
    nodes.map((node) => {
      if (node.kind === "dir") {
        const expanded = Boolean(normalizedQuery) || expandedDirs.has(node.path);
        const dirWatched = watchedDirSet.has(node.path);
        const dirCovered = !dirWatched && isCoveredByWatchedDir(node.path);
        return (
          <div key={`dir:${node.path}`} className="ds-wb-tree-group">
            <div
              className="ds-wb-row ds-wb-dir-row"
              style={{ paddingLeft: `${8 + depth * 12}px` }}
              onClick={() => toggleDirExpand(node.path)}
            >
              <span className="ds-wb-caret" aria-hidden="true">{expanded ? "▾" : "▸"}</span>
              <span className="ds-wb-folder-ico"><FolderIcon /></span>
              <span className="ds-wb-name" title={node.path}>{node.name}</span>
              <span className="ds-wb-count">{node.fileCount}</span>
              <span className="ds-wb-row-actions" onClick={(e) => e.stopPropagation()}>
                {dirWatched ? (
                  <button
                    type="button"
                    className="ds-wb-act ds-wb-act-on"
                    disabled={busyAction}
                    title="停止追踪此目录"
                    aria-label={`停止追踪目录 ${node.path}`}
                    onClick={() => void runAction(() => onRemoveDir(node.path))}
                  >
                    <WatchIcon active={true} />
                  </button>
                ) : (
                  <button
                    type="button"
                    className={`ds-wb-act${dirCovered ? " ds-wb-act-inherited" : ""}`}
                    disabled={busyAction || dirCovered}
                    title={dirCovered ? "已由上层目录追踪覆盖" : "追踪此目录（含后续新增文档）"}
                    aria-label={`追踪目录 ${node.path}`}
                    onClick={() => void runAction(() => onAddDir(node.path))}
                  >
                    <WatchIcon active={dirCovered} />
                  </button>
                )}
              </span>
            </div>
            {expanded && <div className="ds-wb-tree-children">{renderTreeNodes(node.children, depth + 1)}</div>}
          </div>
        );
      }

      const active = node.path === currentFile;
      const watched = watchedByFile.get(node.path);
      const isExplicitFile = Boolean(watchlist?.manifest.files.includes(node.path));
      const isTracked = Boolean(watched);
      return (
        <div
          key={`file:${node.path}`}
          role="button"
          tabIndex={0}
          className={`ds-wb-row ds-wb-file-row${active ? " ds-wb-active" : ""}`}
          style={{ paddingLeft: `${18 + depth * 12}px` }}
          title={`${node.path}（单击当前页切换，⌘+点击新开 Tab）`}
          onClick={(e) => handleFileClick(e, node.path)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onSelectFile(node.path);
            }
          }}
        >
          {watched ? <span className={statusDotClass(watched)} aria-hidden="true" /> : <span className="ds-wb-dot ds-wb-dot-unwatched" aria-hidden="true" />}
          <span className="ds-wb-name">{node.name}</span>
          {watched && (watched.openCommentCount + watched.actionableMarkCount > 0) && (
            <span className="ds-wb-badge">{watched.openCommentCount + watched.actionableMarkCount}</span>
          )}
          <span className="ds-wb-row-actions" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className={`ds-wb-act${isTracked ? " ds-wb-act-on" : ""}`}
              disabled={busyAction}
              title={
                isTracked
                  ? isExplicitFile
                    ? "停止追踪此文件"
                    : `点击单独排除此文件（不再受目录规则「${watched?.sourceDir || "根目录"}」追踪）`
                  : "加入追踪清单（独立保留基线与 Diff）"
              }
              aria-label={isTracked ? `停止追踪 ${node.path}` : `追踪 ${node.path}`}
              onClick={() => void runAction(() => (isTracked ? onRemoveFile(node.path) : onAddFile(node.path)))}
            >
              <WatchIcon active={isTracked} />
            </button>
            {onOpenInNewTab && (
              <button
                type="button"
                className="ds-wb-act"
                title="在新 Tab 中打开"
                aria-label={`在新 Tab 中打开 ${node.path}`}
                onClick={() => onOpenInNewTab(node.path)}
              >
                <NewTabIcon />
              </button>
            )}
          </span>
        </div>
      );
    });

  const watchedDirChips = watchlist?.dirs ?? [];
  const totalTracked = watchlist?.items.length ?? 0;

  return (
    <aside
      className={`ds-workbench ds-workbench-${variant}${className ? ` ${className}` : ""}`}
      aria-label="Doc Studio 工作台"
    >
      <div className="ds-wb-head">
        <span className="ds-wb-title">{variant === "page" ? "Doc Studio 工作台" : "文档与追踪"}</span>
        <span className="ds-spacer" />
        <button
          type="button"
          className="ds-btn ds-icon-btn"
          disabled={filesLoading || watchlistLoading}
          onClick={onRefresh}
          title="刷新工作区文档与追踪状态"
          aria-label="刷新工作区文档与追踪状态"
        >
          ↻
        </button>
        {variant === "drawer" && canPin && onTogglePin && (
          <button
            type="button"
            className={`ds-btn ds-icon-btn${pinned ? " ds-on" : ""}`}
            onClick={onTogglePin}
            title={pinned ? "取消固定（恢复浮层自动收起）" : "固定到左侧（宽屏常驻）"}
            aria-label={pinned ? "取消固定左侧栏" : "固定左侧栏"}
            aria-pressed={pinned}
          >
            <PinIcon pinned={pinned} />
          </button>
        )}
        {variant === "drawer" && onClose && (
          <button
            type="button"
            className="ds-btn ds-icon-btn"
            onClick={onClose}
            title="收起工作台（⌘\）"
            aria-label="收起工作台"
          >
            ✕
          </button>
        )}
      </div>

      <div className="ds-wb-search">
        <input
          type="search"
          className="ds-wb-search-input"
          placeholder="搜索 .md / .tex 文件…"
          aria-label="搜索文档"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>

      {watchlistError && (
        <div className="ds-wb-alert" role="alert">
          <div>{watchlistError}</div>
          {watchlistCorrupted && onRecoverCorrupted && (
            <button
              type="button"
              className="ds-wb-mini-btn"
              style={{ marginTop: 6 }}
              disabled={busyAction}
              onClick={() => void runAction(() => onRecoverCorrupted())}
            >
              备份损坏文件并重置清单
            </button>
          )}
        </div>
      )}

      {watchlist?.truncated && (
        <div className="ds-wb-note" role="status">
          已达单工作区追踪上限（{watchlist.limit} 篇），建议按子目录精确追踪以保持轻快。
        </div>
      )}

      <div className="ds-wb-scroll">
        {/* Section 1: Explicit Watchlist & Pending Review Queue (Vertical Tabs) */}
        <section className="ds-wb-section" aria-label="待审阅与追踪中">
          <div className="ds-wb-sec-head">
            <button
              type="button"
              className="ds-wb-sec-toggle"
              onClick={() => setWatchOpen((v) => !v)}
              aria-expanded={watchOpen}
            >
              <span className="ds-wb-caret" aria-hidden="true">{watchOpen ? "▾" : "▸"}</span>
              <span>待审阅 / 追踪中</span>
              <span className="ds-wb-sec-count">{totalTracked}</span>
            </button>
            <span className="ds-spacer" />
            {diffItems.length > 0 && (
              <button
                type="button"
                className="ds-wb-mini-btn ds-wb-mini-accent"
                title={`开始审阅第 1 份有变更的文档（共 ${diffItems.length} 份）`}
                onClick={() => {
                  const nextTarget = diffItems.find((i) => i.file !== currentFile) ?? diffItems[0];
                  if (nextTarget) onSelectFile(nextTarget.file);
                }}
              >
                逐份审阅 ({diffItems.length})
              </button>
            )}
          </div>

          {watchOpen && (
            <div className="ds-wb-sec-body">
              {watchedDirChips.length > 0 && (
                <div className="ds-wb-dir-chips" aria-label="已追踪目录规则">
                  {watchedDirChips.map((d) => (
                    <span key={`wdir:${d.dir}`} className="ds-wb-dir-chip" title={d.dir || "工作区根目录"}>
                      <FolderIcon />
                      <span className="ds-wb-dir-chip-text">{d.dir || "根目录"} ({d.fileCount})</span>
                      <button
                        type="button"
                        className="ds-wb-dir-chip-x"
                        disabled={busyAction}
                        title={`停止追踪目录 ${d.dir || "根目录"}`}
                        aria-label={`停止追踪目录 ${d.dir || "根目录"}`}
                        onClick={() => void runAction(() => onRemoveDir(d.dir))}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}

              {(totalTracked > 0 || multiPointer) && (
                <div className="ds-wb-watch-actions">
                  {multiPointer && onSendMultiFileToAi && (
                    <button
                      type="button"
                      className="ds-wb-mini-btn ds-wb-mini-primary"
                      onClick={() => onSendMultiFileToAi(multiPointer)}
                      title="把所有带未解决批注/待改标记的追踪文档汇总成一条指令发给 AI"
                    >
                      打包发给 AI
                    </button>
                  )}
                  {diffItems.length > 0 && (
                    <button
                      type="button"
                      className="ds-wb-mini-btn"
                      disabled={busyAction}
                      onClick={() => void runAction(() => onResetBaseline())}
                      title="把全部非编辑中的追踪文档基线重设到当前磁盘内容"
                    >
                      重设基线
                    </button>
                  )}
                  {cleanSingleCount > 0 && (
                    <button
                      type="button"
                      className="ds-wb-mini-btn"
                      disabled={busyAction}
                      onClick={() => void runAction(() => onClearClean())}
                      title={`移除 ${cleanSingleCount} 份当前无变更且无批注的单文件追踪项（保留目录追踪规则）`}
                    >
                      清理干净项 ({cleanSingleCount})
                    </button>
                  )}
                </div>
              )}

              {sortedWatched.length === 0 ? (
                <div className="ds-wb-empty">
                  {totalTracked === 0
                    ? "暂无显式追踪的文档。在下方文档树点眼睛图标追踪单文件或整个目录，关闭 Tab 也会持续保留基线与 Diff。"
                    : "没有匹配搜索词的追踪文档。"}
                </div>
              ) : (
                <div className="ds-wb-list" role="list">
                  {sortedWatched.map((item) => {
                    const active = item.file === currentFile;
                    const isExplicitFile = Boolean(watchlist?.manifest.files.includes(item.file));
                    const subDir = dirOf(item.file);
                    const totalBadge = item.openCommentCount + item.actionableMarkCount;
                    return (
                      <div
                        key={`watch:${item.file}`}
                        role="listitem"
                        className={`ds-wb-row ds-wb-watch-row${active ? " ds-wb-active" : ""}${!item.exists ? " ds-wb-missing" : ""}`}
                        title={statusTitle(item)}
                        onClick={(e) => item.exists && handleFileClick(e, item.file)}
                      >
                        <span className={statusDotClass(item)} aria-hidden="true" />
                        <span className="ds-wb-item-text">
                          <span className="ds-wb-name">{baseName(item.file)}</span>
                          {subDir && <span className="ds-wb-sub">{subDir}</span>}
                        </span>
                        {item.hasConflict && <span className="ds-wb-tag ds-wb-tag-conflict">冲突</span>}
                        {!item.hasConflict && item.hasExternalDiff && <span className="ds-wb-tag ds-wb-tag-diff">待审</span>}
                        {!item.hasConflict && !item.hasExternalDiff && item.isNew && <span className="ds-wb-tag ds-wb-tag-new">新增</span>}
                        {!item.exists && <span className="ds-wb-tag ds-wb-tag-missing">已移出</span>}
                        {totalBadge > 0 && <span className="ds-wb-badge">{totalBadge}</span>}
                        <span className="ds-wb-row-actions" onClick={(e) => e.stopPropagation()}>
                          {item.exists && onOpenInNewTab && (
                            <button
                              type="button"
                              className="ds-wb-act"
                              title="在新 Tab 中打开"
                              aria-label={`在新 Tab 中打开 ${item.file}`}
                              onClick={() => onOpenInNewTab(item.file)}
                            >
                              <NewTabIcon />
                            </button>
                          )}
                          <button
                            type="button"
                            className="ds-wb-act"
                            disabled={busyAction}
                            title={
                              isExplicitFile
                                ? "停止追踪此文件"
                                : `单独排除此文件（不再受目录规则「${item.sourceDir || "根目录"}」追踪）`
                            }
                            aria-label={`停止追踪 ${item.file}`}
                            onClick={() => void runAction(() => onRemoveFile(item.file))}
                          >
                            ×
                          </button>
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </section>

        {/* Section 2: Focused Workspace Document Tree (.md / .tex only) */}
        <section className="ds-wb-section" aria-label="工作区文档">
          <div className="ds-wb-sec-head">
            <button
              type="button"
              className="ds-wb-sec-toggle"
              onClick={() => setTreeOpen((v) => !v)}
              aria-expanded={treeOpen}
            >
              <span className="ds-wb-caret" aria-hidden="true">{treeOpen ? "▾" : "▸"}</span>
              <span>工作区文档</span>
              <span className="ds-wb-sec-count">{files.length}</span>
            </button>
            <span className="ds-spacer" />
            {!watchedDirSet.has("") && files.length > 0 && (
              <button
                type="button"
                className="ds-wb-mini-btn"
                disabled={busyAction}
                title="追踪整个工作区目录下的所有 .md / .tex 文档（含后续新增）"
                onClick={() => void runAction(() => onAddDir(""))}
              >
                追踪全部
              </button>
            )}
          </div>

          {treeOpen && (
            <div className="ds-wb-sec-body">
              {filesLoading && files.length === 0 ? (
                <div className="ds-wb-empty">正在扫描工作区文档…</div>
              ) : tree.children.length === 0 ? (
                <div className="ds-wb-empty">{normalizedQuery ? "没有匹配的 .md / .tex 文档。" : "当前工作区下未找到 .md / .tex 文档。"}</div>
              ) : (
                <div className="ds-wb-tree" role="tree">
                  {renderTreeNodes(tree.children, 0)}
                </div>
              )}
            </div>
          )}
        </section>
      </div>
    </aside>
  );
}
