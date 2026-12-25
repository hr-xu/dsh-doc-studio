/**
 * `sidebar.right.pane.tab` body for kind `doc-studio`.
 *
 * Receives the session-scope standard props (`sessionId`, `inputActions`) plus
 * the framework-bound `useTabInfo` hook — see docs/STEP0-CLIENT-CONTRACT.md §2.3/§3.3.
 * Coexistence hardening for `ds-bot`:
 *  1. Supports manual workspace folder override when chatting with a Bot whose default
 *     cwd is `~/.dsh/bot/workspace` or undefined, and auto-splits `absolute` file addresses.
 *  2. Falls back to copying the compact pointer prompt to clipboard when Composer direct
 *     injection is unavailable (e.g. DS Bot group chat view or mid-turn busy state).
 */
import { useEffect, useMemo, useState } from "react";
import { createHttpAdapter, DocStudioView, isSupportedFile, type ComposerPointer } from "@dsh-doc-studio/editor";
import { isDefaultOpenEnabled, setDefaultOpenEnabled, subscribeDefaultOpen } from "./default-open.js";
import { clearTabActiveFile, hasAnyDirtyTab, setTabActiveFile, setTabDirty } from "./tab-title-store.js";
import { absoluteFileAddress, parseFileAddress, sessionDirectory, sessionFileAddress } from "./dsh-compat.js";
import { getRootContext } from "./root.js";
import type { DocStudioBodyProps } from "./dsh-types.js";

function splitAbsoluteFile(absPath: string, baseWorkdir?: string): { workdir: string; relFile: string } {
  const norm = absPath.replace(/\\/g, "/");
  if (baseWorkdir) {
    const cleanBase = baseWorkdir.replace(/\\/g, "/").replace(/\/+$/, "");
    if (norm.startsWith(`${cleanBase}/`)) {
      return { workdir: cleanBase, relFile: norm.slice(cleanBase.length + 1) };
    }
  }
  const slash = norm.lastIndexOf("/");
  if (slash <= 0) return { workdir: "/", relFile: norm.replace(/^\/+/, "") };
  return { workdir: norm.slice(0, slash), relFile: norm.slice(slash + 1) };
}

export function DocStudioBody({ useTabInfo, sessionId, inputActions, t }: DocStudioBodyProps) {
  const { tab } = useTabInfo();
  const ctx = getRootContext();
  const adapter = useMemo(() => createHttpAdapter(), []);
  const sessionWorkdir = useMemo(() => sessionDirectory(ctx.sessions, sessionId), [ctx, sessionId]);
  const [overrideWorkdir, setOverrideWorkdir] = useState<string>("");
  const [draftWorkdir, setDraftWorkdir] = useState<string>("");
  const [notice, setNotice] = useState<string | null>(null);
  const [defaultOpen, setDefaultOpen] = useState<boolean>(() => isDefaultOpenEnabled());

  useEffect(() => subscribeDefaultOpen(setDefaultOpen), []);
  useEffect(() => () => clearTabActiveFile(tab.id), [tab.id]);

  const params = tab.navigation.params as { file?: string; workdir?: string; line?: number } | undefined;
  const resolvedTarget = useMemo(() => {
    const fromAddress = parseFileAddress(tab.contentId);
    const activeBase = overrideWorkdir.trim() || params?.workdir?.trim() || sessionWorkdir;
    if (fromAddress && isSupportedFile(fromAddress.path)) {
      // Absolute paths (whatever address scope they arrived in) resolve against their own directory.
      if (fromAddress.scope === "absolute" || fromAddress.path.startsWith("/")) {
        const split = splitAbsoluteFile(fromAddress.path, activeBase);
        return { workdir: split.workdir, file: split.relFile };
      }
      return { workdir: activeBase, file: fromAddress.path };
    }
    const paramFile = params?.file && isSupportedFile(params.file) ? params.file : undefined;
    return { workdir: activeBase, file: paramFile };
  }, [tab.contentId, params?.file, params?.workdir, overrideWorkdir, sessionWorkdir]);

  useEffect(() => {
    setDraftWorkdir(resolvedTarget.workdir ?? "");
  }, [resolvedTarget.workdir]);

  const onCompose = async (pointer: ComposerPointer) => {
    let ok = false;
    try {
      ok = inputActions.insertQuote(pointer.text, pointer.summary);
    } catch {
      ok = false;
    }
    if (!ok) {
      try {
        await navigator.clipboard.writeText(pointer.text);
        setNotice(t("compose.copiedFallback"));
      } catch {
        setNotice(t("compose.failed"));
      }
      return;
    }
    const binding = ctx.sessions.binding(sessionId);
    if (binding) ctx.conversation.input.for(binding.ctx).focus();
    setNotice(null);
  };

  const applyDraftWorkdir = () => {
    const trimmed = draftWorkdir.trim();
    if (trimmed) setOverrideWorkdir(trimmed);
  };

  const addressForRelFile = (relFile: string): string => {
    const cleanWorkdir = (resolvedTarget.workdir ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
    const cleanSession = (sessionWorkdir ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
    if (cleanWorkdir && cleanWorkdir !== cleanSession) {
      return absoluteFileAddress(`${cleanWorkdir}/${relFile}`);
    }
    return sessionFileAddress(sessionId, relFile);
  };

  const handleOpenInNewTab = (relFile: string) => {
    ctx.sidebarRight.openResource(addressForRelFile(relFile), { kind: "doc-studio" });
  };

  const handleOpenNativePreview = (relFile: string) => {
    ctx.sidebarRight.openResource(addressForRelFile(relFile), { kind: "text" });
  };

  if (!resolvedTarget.workdir) {
    return (
      <div className="ds-studio ds-studio-notice" role="status">
        <p>{t("status.noWorkdir")}</p>
        <div style={{ display: "flex", gap: 6, marginTop: 8, width: "100%", maxWidth: 460 }}>
          <input
            type="text"
            className="ds-btn"
            style={{ flex: 1, textAlign: "left" }}
            placeholder={t("workdir.placeholder")}
            value={draftWorkdir}
            onChange={(e) => setDraftWorkdir(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && applyDraftWorkdir()}
          />
          <button type="button" className="ds-btn ds-btn-primary" onClick={applyDraftWorkdir}>
            {t("workdir.apply")}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="ds-studio-host">
      {notice && (
        <div className="ds-rail-orphans" role="status">
          {notice}
          <button type="button" className="ds-btn" onClick={() => setNotice(null)}>
            ×
          </button>
        </div>
      )}
      <DocStudioView
        key={`${resolvedTarget.workdir}/${resolvedTarget.file ?? "__workbench__"}`}
        adapter={adapter}
        workdir={resolvedTarget.workdir}
        file={resolvedTarget.file}
        navRevision={tab.navigation.revision}
        onFileChange={(nextFile) => setTabActiveFile(tab.id, nextFile)}
        onDirtyChange={(isDirty) => setTabDirty(tab.id, isDirty)}
        workbenchMode={resolvedTarget.file ? "doc" : "page"}
        visible={tab.visible}
        author="user"
        onCompose={onCompose}
        onOpenInNewTab={handleOpenInNewTab}
        onOpenNativePreview={handleOpenNativePreview}
        defaultOpenEnabled={defaultOpen}
        onToggleDefaultOpen={(next) => {
          if (hasAnyDirtyTab()) return false;
          setDefaultOpenEnabled(next);
          return true;
        }}
      />
    </div>
  );
}
