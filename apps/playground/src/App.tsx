import { useCallback, useEffect, useRef, useState } from "react";
import {
  createHttpAdapter,
  createMockAdapter,
  detectAdapter,
  PLAYGROUND_WORKDIR,
  SAMPLE_MD_PATH,
  SAMPLE_TEX_PATH,
  type ComposerPointer,
  type DocStudioAdapter,
  type DocStudioViewHandle,
  type MockDocStudioAdapter,
} from "@dsh-doc-studio/editor";
import { DocStudioView } from "@dsh-doc-studio/editor";
import "@dsh-doc-studio/editor/styles";

type Source = "mock" | "http";

/** Paragraphs the simulated agent rewrites (must also exist in the local-edit simulation). */
const AGENT_EDITS: Record<string, { find: string; replace: string }> = {
  [SAMPLE_MD_PATH]: {
    find: "实验表明，当 chunk 大小从 512 增至 1024 token 时",
    replace: "我们在 3 个公开数据集上复现后发现：当 chunk 大小从 512 增至 1024 token 时",
  },
  [SAMPLE_TEX_PATH]: {
    find: "However, the precise mechanism\nremains debated",
    replace: "Yet the precise mechanism\nremains contested in the literature",
  },
};

/** The same sentence the "local" editor touches, so the two collide on one line. */
const LOCAL_CONFLICT: Record<string, { find: string; replace: string }> = {
  [SAMPLE_MD_PATH]: {
    find: "实验表明，当 chunk 大小从 512 增至 1024 token 时",
    replace: "【本地改】初步实验显示，当 chunk 大小从 512 增至 1024 token 时",
  },
  [SAMPLE_TEX_PATH]: {
    find: "However, the precise mechanism\nremains debated",
    replace: "However, the exact mechanism\nremains debated",
  },
};

/** A formula/citation-bearing sentence per sample, for the Cmd+K demo. */
const CMDK_SAMPLE: Record<string, { start: string; end: string }> = {
  [SAMPLE_MD_PATH]: { start: "给定查询 $q$", end: "为条件产出回答。" },
  [SAMPLE_TEX_PATH]: { start: "Large language models exhibit", end: "\\cite{wei2022emergent}." },
};

/** Paragraphs only the agent touches (no conflict with the local edit). */
const AGENT_SECOND_EDIT: Record<string, { find: string; replace: string }> = {
  [SAMPLE_MD_PATH]: { find: "1. 多跳检索中的误差累积如何量化？", replace: "1. 多跳检索中的误差累积如何量化？能否给出置信区间？" },
  [SAMPLE_TEX_PATH]: { find: "(iii) open-source tooling.", replace: "(iii) open-source tooling released under Apache-2.0." },
};

/**
 * Left-hand Composer simulator: shows exactly what `inputActions.insertQuote(text, summary)`
 * would put into the DSH input box.
 */
function ComposerPreview({ pointer, onClose }: { pointer: ComposerPointer; onClose: () => void }) {
  return (
    <div className="ds-modal-backdrop" onClick={onClose}>
      <div className="ds-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="插入左侧对话预览">
        <h3>模拟插入左侧 Composer（inputActions.insertQuote）</h3>
        <p style={{ opacity: 0.7, margin: "0 0 8px" }}>
          Composer 内显示的引用芯片：
          <strong style={{ marginLeft: 6 }}>
            {pointer.summary.label} · {pointer.summary.title}
            {pointer.summary.detail ? ` · ${pointer.summary.detail}` : ""}
          </strong>
        </p>
        <p style={{ opacity: 0.85, margin: "0 0 6px" }}>{pointer.summary.body}</p>
        <p style={{ opacity: 0.7, margin: "8px 0 4px" }}>实际随消息发送的文本：</p>
        <pre>{pointer.text}</pre>
        <div className="ds-modal-actions">
          <button type="button" className="ds-btn" onClick={() => void navigator.clipboard?.writeText(pointer.text)}>
            复制文本
          </button>
          <button type="button" className="ds-btn ds-btn-primary" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}

export function App() {
  const [source, setSource] = useState<Source>("mock");
  const [dark, setDark] = useState(false);
  const [selectedFile, setSelectedFile] = useState<string>(() => {
    const param = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("file") : null;
    return param || SAMPLE_MD_PATH;
  });
  const [workdirOverride] = useState<string>(() => {
    const param = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("workdir") : null;
    return param || PLAYGROUND_WORKDIR;
  });
  const [adapter, setAdapter] = useState<DocStudioAdapter>(() => {
    const param = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("mode") : null;
    if (param === "http") return createHttpAdapter();
    return createMockAdapter(undefined, 60);
  });
  const [mock, setMock] = useState<MockDocStudioAdapter | null>(() => (adapter.kind === "mock" ? (adapter as MockDocStudioAdapter) : null));
  const [pointer, setPointer] = useState<ComposerPointer | null>(null);
  const [status, setStatus] = useState("Mock Adapter（内存）· 事件流 2s 轮转");
  const [currentFile, setCurrentFile] = useState<string | null>(null);
  const [eventCount, setEventCount] = useState({ sync: 0, comments: 0, watchlist: 0, rotate: 0 });
  const [log, setLog] = useState<string[]>([]);
  const view = useRef<DocStudioViewHandle>(null);

  const note = useCallback((line: string) => setLog((l) => [`${new Date().toLocaleTimeString()} ${line}`, ...l].slice(0, 8)), []);

  // Exercise the 6s-rotating SSE client against the mock (rotate every 2s here).
  useEffect(() => {
    if (!mock) return;
    mock.setRotateMs(2000);
    return mock.subscribeEvents(
      PLAYGROUND_WORKDIR,
      (event) => {
        setEventCount((c) => ({ ...c, [event.type]: c[event.type] + 1 }));
        if (event.type === "sync") note(`sync 事件：${event.state.file} ${event.state.hasConflict ? `冲突 ×${event.state.conflictCount}` : event.state.hasExternalDiff ? "外部改动" : "无差异"}`);
        if (event.type === "comments") note(`comments 事件：${event.file}（${event.threads.length} 条）`);
        if (event.type === "watchlist") note(`watchlist 事件：${event.reason}${event.file ? ` · ${event.file}` : ""}`);
        if (event.type === "rotate") note("rotate → 150ms 后续连");
      },
      new AbortController().signal,
    );
  }, [mock, note]);

  const switchSource = useCallback(async (next: Source) => {
    setSource(next);
    if (next === "mock") {
      const m = createMockAdapter(undefined, 60);
      setMock(m);
      setAdapter(m);
      setStatus("Mock Adapter（内存）· 事件流 2s 轮转");
      return;
    }
    setStatus("探测 /api/doc-studio …");
    const detected = await detectAdapter();
    setMock(detected.kind === "mock" ? (detected as MockDocStudioAdapter) : null);
    setAdapter(detected);
    setStatus(detected.kind === "http" ? "HTTP Adapter：已连接真实后端" : "未检测到后端，回退 Mock");
  }, []);

  useEffect(() => {
    document.documentElement.dataset.dsDarkTheme = dark ? "" : "";
    if (!dark) delete document.documentElement.dataset.dsDarkTheme;
  }, [dark]);

  /** ⚡ Simulated external agent: rewrites two paragraphs on disk and replies to an open thread. */
  const simulateAgent = () => {
    const f = currentFile;
    if (!mock || !f) return;
    const open = mock.store.threads.find((t) => t.file === f && t.status === "open" && !t.orphaned);
    mock.simulateExternalChange(
      f,
      (disk) => {
        let next = disk.replace(AGENT_EDITS[f]!.find, AGENT_EDITS[f]!.replace);
        next = next.replace(AGENT_SECOND_EDIT[f]!.find, AGENT_SECOND_EDIT[f]!.replace);
        return next;
      },
      open ? { threadId: open.id, body: "已按批注改写两处段落（模拟 Codex），请逐块审阅红绿 Diff。", author: "codex" } : undefined,
    );
    note("模拟 Agent 改稿：磁盘已修改 2 处段落");
  };

  /** ⚡ Simulated concurrent conflict: a local unsaved edit and an external edit on the same sentence. */
  const simulateConflict = async () => {
    const f = currentFile;
    if (!mock || !f || !view.current) return;
    view.current.applyLocalEdit((doc) => doc.replace(LOCAL_CONFLICT[f]!.find, LOCAL_CONFLICT[f]!.replace));
    note("本地未保存编辑：同一句被手动修改");
    await new Promise((r) => setTimeout(r, 450)); // let the 400ms dirty → watchSync debounce land
    mock.simulateExternalChange(f, (disk) => disk.replace(AGENT_EDITS[f]!.find, AGENT_EDITS[f]!.replace));
    note("外部 Agent 同时改写同一句 → 期待冲突横幅");
  };

  /** ✨ Select a formula/citation-bearing sentence of the current sample and open Cmd+K. */
  const openSampleCmdK = () => {
    const f = currentFile;
    const doc = view.current?.getDoc();
    const sample = f ? CMDK_SAMPLE[f] : undefined;
    if (!f || !doc || !sample || !view.current) return;
    const from = doc.indexOf(sample.start);
    const end = doc.indexOf(sample.end, from);
    if (from === -1 || end === -1) return;
    view.current.openCmdK(from, Math.min(doc.length, end + sample.end.length));
    note(`Cmd+K：已选中 ${f} 中一段含公式/引用的句子`);
  };

  return (
    <div className={`pg-root ds-theme-fallback ${dark ? "ds-theme-fallback-dark" : ""}`} data-ds-dark-theme={dark ? "" : undefined}>
      <header className="pg-header">
        <strong>dsh-doc-studio · Playground</strong>
        <span className="ds-seg">
          <button type="button" className={source === "mock" ? "ds-on" : ""} onClick={() => void switchSource("mock")}>
            Mock
          </button>
          <button type="button" className={source === "http" ? "ds-on" : ""} onClick={() => void switchSource("http")}>
            连真后端
          </button>
        </span>
        <span className="ds-seg" role="group" aria-label="示例文档">
          <button type="button" className={selectedFile === SAMPLE_MD_PATH ? "ds-on" : ""} onClick={() => setSelectedFile(SAMPLE_MD_PATH)}>
            Markdown
          </button>
          <button type="button" className={selectedFile === SAMPLE_TEX_PATH ? "ds-on" : ""} onClick={() => setSelectedFile(SAMPLE_TEX_PATH)}>
            LaTeX
          </button>
        </span>
        <span style={{ opacity: 0.7, fontSize: 12 }}>{status}</span>
        <span className="ds-spacer" />
        <button type="button" className="ds-btn ds-btn-agent" onClick={simulateAgent} disabled={!mock || !currentFile} title="模拟外部 Codex/Bot 改写当前文档两处段落并回复一条批注">
          ⚡ 模拟 Agent 改稿 + 回评
        </button>
        <button type="button" className="ds-btn ds-btn-cmdk" onClick={openSampleCmdK} disabled={!currentFile} title="选中一段含公式/引用的句子并打开 Cmd+K 浮层">
          ✨ 选中示例句并打开 Cmd+K
        </button>
        <button type="button" className="ds-btn" onClick={() => void simulateConflict()} disabled={!mock || !currentFile} title="本地未保存编辑与外部改动触及同一句">
          ⚡ 模拟并发冲突
        </button>
        <label style={{ fontSize: 12, display: "inline-flex", gap: 4, alignItems: "center" }}>
          <input type="checkbox" checked={dark} onChange={(e) => setDark(e.target.checked)} />
          暗色
        </label>
      </header>
      <div className="pg-stage">
        <aside className="pg-chat">
          <div className="pg-chat-title">
            左侧对话（DSH 原生）· 事件 sync {eventCount.sync} / comments {eventCount.comments} / rotate {eventCount.rotate}
          </div>
          <div className="pg-chat-body">
            {pointer ? (
              <div className="pg-quote">
                <div className="pg-quote-label">
                  {pointer.summary.label} · {pointer.summary.title}
                  {pointer.summary.detail ? ` · ${pointer.summary.detail}` : ""}
                </div>
                <div>{pointer.summary.body}</div>
              </div>
            ) : (
              <div className="pg-chat-hint">
                <p>在右侧划词添加批注 → 勾选 → 「插入左侧对话」，这里会出现引用芯片。</p>
                <p className="pg-guide">
                  <strong>Cmd+K 操作指引</strong>
                  <br />· 划选一段文字按 <kbd>⌘K</kbd>（或点划词条「✨ 改写 / 提问」）；无选区时自动选中当前行
                  <br />· <strong>Edit</strong>：输入一句话指令 → 改写流式汇入下方红绿 Diff；<kbd>⌘↵</kbd> 采纳并保存，<kbd>Esc</kbd> 字节级回滚
                  <br />· <strong>Ask</strong>：回答只在气泡内渲染（含 KaTeX），不碰正文；可复制 / 插入选区下方 / 存为批注
                </p>
              </div>
            )}
            <div className="pg-log">
              {log.map((l, i) => (
                <div key={i}>{l}</div>
              ))}
            </div>
          </div>
          <div className="pg-composer">
            {pointer ? <span className="pg-chip">{pointer.summary.label}</span> : <span className="pg-placeholder">给 DSH 发送消息…</span>}
            <button type="button" className="ds-btn ds-btn-primary" disabled={!pointer}>
              发送
            </button>
          </div>
        </aside>
        <main className="pg-doc">
          <DocStudioView ref={view} adapter={adapter} workdir={workdirOverride} file={selectedFile} onFileChange={setCurrentFile} onCompose={(p) => setPointer(p)} />
        </main>
      </div>
      {pointer && <ComposerPreview pointer={pointer} onClose={() => setPointer(null)} />}
    </div>
  );
}
