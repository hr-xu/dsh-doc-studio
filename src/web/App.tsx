import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createHttpAdapter, DocStudioView, type ComposerPointer } from "@dsh-doc-studio/editor";

interface StandaloneInfo {
  ok: true;
  workdir: string;
  version: string;
  byokConfigured: boolean;
}

function baseName(path: string): string {
  const clean = path.replace(/[\\/]+$/, "");
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || clean;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to execCommand fallback
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export function App() {
  const initialParams = useMemo(() => new URLSearchParams(window.location.search), []);
  const [serverWorkdir, setServerWorkdir] = useState<string>("");
  const [workdir, setWorkdir] = useState<string>(() => initialParams.get("workdir") ?? "");
  const [initialFile] = useState<string | undefined>(() => initialParams.get("file") || undefined);
  const [activeFile, setActiveFile] = useState<string | null>(initialFile ?? null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [dark, setDark] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem("doc-studio:standalone-theme");
      if (saved === "dark") return true;
      if (saved === "light") return false;
    } catch {
      // ignore storage errors
    }
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
  });

  const [handoff, setHandoff] = useState<{
    pointer: ComposerPointer;
    copied: boolean;
    modalOpen: boolean;
  } | null>(null);
  const handoffTimerRef = useRef(0);

  const adapter = useMemo(() => createHttpAdapter({ baseURI: `${window.location.origin}/` }), []);

  // Sync theme with body[data-ds-dark-theme] and OS color scheme changes.
  useEffect(() => {
    document.body.toggleAttribute("data-ds-dark-theme", dark);
  }, [dark]);

  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!mq) return;
    const onChange = (e: MediaQueryListEvent) => {
      try {
        if (!localStorage.getItem("doc-studio:standalone-theme")) setDark(e.matches);
      } catch {
        setDark(e.matches);
      }
    };
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, []);

  // Keyboard shortcut Alt+Shift+T to flip light/dark theme without adding toolbar chrome.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && e.shiftKey && e.key.toLowerCase() === "t") {
        e.preventDefault();
        setDark((prev) => {
          const next = !prev;
          try {
            localStorage.setItem("doc-studio:standalone-theme", next ? "dark" : "light");
          } catch {
            // ignore
          }
          return next;
        });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Load standalone server metadata (default workdir).
  useEffect(() => {
    let alive = true;
    void fetch("/api/doc-studio/standalone/info", { credentials: "include" })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as StandaloneInfo;
      })
      .then((info) => {
        if (!alive) return;
        setServerWorkdir(info.workdir);
        setWorkdir((prev) => prev || info.workdir);
      })
      .catch((err) => {
        if (!alive) return;
        setBootError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      alive = false;
    };
  }, []);

  // Keep browser URL & title synced with the currently open file so reload restores it cleanly.
  const handleFileChange = useCallback(
    (nextFile: string | null) => {
      setActiveFile(nextFile);
      const qs = new URLSearchParams();
      if (workdir && workdir !== serverWorkdir) qs.set("workdir", workdir);
      if (nextFile) qs.set("file", nextFile);
      const nextUrl = qs.toString() ? `/?${qs.toString()}` : "/";
      window.history.replaceState(null, "", nextUrl);
    },
    [workdir, serverWorkdir],
  );

  useEffect(() => {
    if (activeFile) document.title = `${baseName(activeFile)} — Doc Studio`;
    else if (workdir) document.title = `${baseName(workdir)} — Doc Studio`;
    else document.title = "Doc Studio";
  }, [activeFile, workdir]);

  useEffect(() => () => window.clearTimeout(handoffTimerRef.current), []);

  const handleCompose = useCallback((pointer: ComposerPointer) => {
    window.clearTimeout(handoffTimerRef.current);
    void copyTextToClipboard(pointer.text).then((copied) => {
      setHandoff({ pointer, copied, modalOpen: !copied });
      if (copied) {
        handoffTimerRef.current = window.setTimeout(() => {
          setHandoff((cur) => (cur && !cur.modalOpen ? null : cur));
        }, 7000);
      }
    });
  }, []);

  const handleOpenInNewTab = useCallback(
    (targetFile: string) => {
      const qs = new URLSearchParams();
      if (workdir && workdir !== serverWorkdir) qs.set("workdir", workdir);
      qs.set("file", targetFile);
      window.open(`/?${qs.toString()}`, "_blank", "noopener");
    },
    [workdir, serverWorkdir],
  );

  const workdirControl = useMemo(
    () => ({
      sessionWorkdir: serverWorkdir || undefined,
      onOverride: (next: string) => {
        setWorkdir(next);
        const qs = new URLSearchParams();
        if (next && next !== serverWorkdir) qs.set("workdir", next);
        window.history.replaceState(null, "", qs.toString() ? `/?${qs.toString()}` : "/");
      },
      onReset: () => {
        if (!serverWorkdir) return;
        setWorkdir(serverWorkdir);
        window.history.replaceState(null, "", "/");
      },
    }),
    [serverWorkdir],
  );

  if (bootError) {
    return (
      <div className={`ds-standalone-root ds-theme-fallback ${dark ? "ds-theme-fallback-dark" : ""}`} data-ds-dark-theme={dark ? "" : undefined}>
        <div className="ds-standalone-loading">无法连接到 Doc Studio 本地服务（{bootError}）。请从终端或 AI 提供的完整链接重新打开。</div>
      </div>
    );
  }

  if (!workdir) {
    return (
      <div className={`ds-standalone-root ds-theme-fallback ${dark ? "ds-theme-fallback-dark" : ""}`} data-ds-dark-theme={dark ? "" : undefined}>
        <div className="ds-standalone-loading">正在连接本地工作区…</div>
      </div>
    );
  }

  return (
    <div
      className={`ds-standalone-root ds-theme-fallback ${dark ? "ds-theme-fallback-dark" : ""}`}
      data-ds-dark-theme={dark ? "" : undefined}
    >
      <DocStudioView
        adapter={adapter}
        workdir={workdir}
        file={initialFile}
        workbenchMode={initialFile ? "doc" : "page"}
        workdirControl={workdirControl}
        onFileChange={handleFileChange}
        onOpenInNewTab={handleOpenInNewTab}
        onCompose={handleCompose}
      />

      {handoff && !handoff.modalOpen && (
        <div className="ds-handoff-bar" role="status" aria-live="polite">
          <span className={`ds-handoff-dot ${handoff.copied ? "" : "is-warn"}`} />
          <div className="ds-handoff-text">
            {handoff.copied ? "已复制审阅指令，切回你的 AI 对话粘贴回车即可" : "请手动复制下方审阅指令发给你的 AI"}
            <span className="ds-handoff-sub">
              {handoff.pointer.summary.title}
              {handoff.pointer.summary.detail ? ` · ${handoff.pointer.summary.detail}` : ""}
            </span>
          </div>
          <div className="ds-handoff-actions">
            <button
              type="button"
              className="ds-handoff-btn"
              onClick={() => {
                window.clearTimeout(handoffTimerRef.current);
                setHandoff((cur) => (cur ? { ...cur, modalOpen: true } : cur));
              }}
            >
              查看指令
            </button>
            <button
              type="button"
              className="ds-handoff-btn is-primary"
              onClick={() => {
                void copyTextToClipboard(handoff.pointer.text).then((ok) => {
                  setHandoff((cur) => (cur ? { ...cur, copied: ok } : cur));
                });
              }}
            >
              再复制
            </button>
            <button type="button" className="ds-handoff-btn" onClick={() => setHandoff(null)}>
              关闭
            </button>
          </div>
        </div>
      )}

      {handoff?.modalOpen && (
        <div className="ds-handoff-modal-backdrop" onClick={() => setHandoff(null)}>
          <div className="ds-handoff-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="发给 AI 的审阅指令">
            <h3>发给 AI 的审阅指令</h3>
            <p>粘贴到 Codex / Claude Code / Cursor / 任意已接入 Doc Studio MCP 的对话窗口并回车；AI 修改本地文件后，此页面会实时显示红绿 Diff。</p>
            <textarea
              readOnly
              value={handoff.pointer.text}
              onFocus={(e) => e.currentTarget.select()}
              autoFocus
            />
            <div className="ds-handoff-modal-actions">
              <button type="button" className="ds-handoff-btn" onClick={() => setHandoff(null)}>
                关闭
              </button>
              <button
                type="button"
                className="ds-handoff-btn is-primary"
                onClick={() => {
                  void copyTextToClipboard(handoff.pointer.text).then((ok) => {
                    if (ok) setHandoff({ ...handoff, copied: true, modalOpen: false });
                  });
                }}
              >
                复制指令
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
