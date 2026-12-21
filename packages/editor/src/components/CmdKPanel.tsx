/**
 * Cmd+K floating panel: Edit (stream into red/green Diff) / Ask (markdown+KaTeX bubble).
 * Positioned by the host over the selection; owns no editor state.
 */
import { useEffect, useRef, useState } from "react";
import { CommentDraftController } from "../comment-draft.js";
import type { InlineEditMeta, InlineSessionPhase } from "../extensions/cmd-k.js";
import { MarkdownLite } from "./MarkdownLite.js";
import { modelLabel, type InlineModelPreference } from "../inline-model-preference.js";

export type CmdKMode = "edit" | "ask";

/** Host model list for the picker: `null` value = 跟随宿主（the host default）. */
export interface ModelPickerProps {
  value: InlineModelPreference;
  current: InlineModelPreference;
  models: readonly { provider: string; model: string; label?: string }[];
  loading: boolean;
  error: string | null;
  /** Set by the panel while a run is streaming or waiting for a decision. */
  disabled?: boolean;
  onChange(next: InlineModelPreference): void;
  onRetry(): void;
}

export function ModelPicker(props: ModelPickerProps) {
  const { value, current, models, loading, error, disabled } = props;
  const label = current ? `跟随宿主 · ${modelLabel(current)}` : "跟随宿主";
  const key = (m: { provider: string; model: string }) => JSON.stringify([m.provider, m.model]);
  const absent = value && !models.some(m => key(m) === key(value));
  return (
    <span className="ds-cmdk-model" title={error ? `模型列表加载失败：${error}` : "提问与改写都使用这个模型"}>
      <select
        aria-label="模型"
        className="ds-cmdk-model-select"
        value={value ? key(value) : ""}
        disabled={disabled || loading}
        onChange={(e) => {
          const route = e.target.value;
          const hit = route ? models.find((m) => key(m) === route) : undefined;
          props.onChange(hit ? { provider: hit.provider, model: hit.model } : null);
        }}
      >
        <option value="">{label}</option>
        {absent && <option value={key(value)} disabled>{modelLabel(value)}{loading ? "" : "（未列出）"}</option>}
        {models.map((m) => (
            <option key={key(m)} value={key(m)}>
              {modelLabel(m)}
            </option>
          ))}
      </select>
      {loading && <span className="ds-cmdk-model-hint">加载模型…</span>}
      {!loading && error && (
        <button type="button" className="ds-btn ds-cmdk-model-retry" onClick={props.onRetry} title={error}>
          重试
        </button>
      )}
    </span>
  );
}

export interface CmdKPanelProps {
  /** Monotonic session counter so opening Cmd+K at a new selection always resets local input. */
  sessionId?: number;
  mode: CmdKMode;
  onModeChange(mode: CmdKMode): void;
  instruction: string;
  onInstructionChange(value: string): void;
  phase: InlineSessionPhase;
  buffer: string;
  /** True while a reasoning model is thinking before emitting text deltas. */
  thinking?: boolean;
  meta: InlineEditMeta | null;
  error: string | null;
  /** Top offset (px) inside the editor pane. */
  top: number;
  fileKind: "md" | "tex";
  /** True when opened at a 0-length insertion point (e.g. a blank line) rather than a text selection. */
  isInsertion?: boolean;
  /** Model picker (ask and edit share one choice). Omitted when the host lists no models. */
  modelPicker?: ModelPickerProps;
  onSubmit(): void;
  /** Retry after an error with the same instruction. */
  onRetry(): void;
  onAbort(): void;
  onConfirm(): void;
  onClose(): void;
  onInsertBelow(text: string): void;
  onSaveAsComment(text: string): void;
}

const EDIT_PRESETS: Record<"md" | "tex", string[]> = {
  md: ["学术凝练", "语法润色", "精简降重"],
  tex: ["学术凝练", "语法润色", "更严谨的表述"],
};
const INSERT_PRESETS = ["补充过渡段", "举一个具体例子", "补充总结要点"];
const ASK_PRESETS = ["解释这段推导", "检查符号一致性", "这段的论证漏洞？"];

export function CmdKPanel(props: CmdKPanelProps) {
  const { phase, mode, buffer, isInsertion } = props;
  const inputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const [localInstruction, setLocalInstruction] = useState(props.instruction);
  const streaming = phase === "streaming";
  const done = phase === "done";

  useEffect(() => {
    setLocalInstruction(props.instruction);
  }, [props.instruction, mode, props.sessionId]);

  useEffect(() => {
    inputRef.current?.focus();
  }, [mode, props.sessionId]);

  const flushAndSubmit = () => {
    const latest = inputRef.current?.value ?? localInstruction;
    if (latest !== localInstruction) setLocalInstruction(latest);
    props.onInstructionChange(latest);
    if (!latest.trim()) return;
    props.onSubmit();
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    event.stopPropagation();
    if (composingRef.current || CommentDraftController.isComposing(event)) return;
    if (CommentDraftController.isCancelShortcut(event)) {
      event.preventDefault();
      if (streaming || done) props.onAbort();
      else props.onClose();
      return;
    }
    // Native controls own Enter and arrow keys (including the model picker).
    if ((event.target as HTMLElement).closest("select,button,[role=listbox],[role=combobox]")) return;
    if (event.key === "Enter" && !event.metaKey && !event.ctrlKey && !streaming && !done) {
      event.preventDefault();
      flushAndSubmit();
      return;
    }
    if (event.key === "Escape") {
      // Reserve Esc 100% for Chinese IME while focus is inside the instruction input.
      if (CommentDraftController.isTextInputTarget(event.target)) return;
      event.preventDefault();
      if (streaming || done) props.onAbort();
      else props.onClose();
      return;
    }
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && done && mode === "edit") {
      event.preventDefault();
      props.onConfirm();
    }
  };

  return (
    <div className={`ds-cmdk ds-cmdk-${phase}`} style={{ top: Math.max(4, props.top) }} onKeyDown={onKeyDown} role="dialog" aria-label={isInsertion ? "Cmd+K 插入内容" : "Cmd+K 选区精修"}>
      <div className="ds-cmdk-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={mode === "edit"} className={mode === "edit" ? "ds-on" : ""} onClick={() => props.onModeChange("edit")} disabled={streaming || done}>
          {isInsertion ? "插入" : "改写"}
        </button>
        <button type="button" role="tab" aria-selected={mode === "ask"} className={mode === "ask" ? "ds-on" : ""} onClick={() => props.onModeChange("ask")} disabled={streaming || done}>
          提问
        </button>
        <span className="ds-spacer" />
        {props.modelPicker && <ModelPicker {...props.modelPicker} disabled={streaming || done} />}
        {props.meta && (
          <span className="ds-cmdk-meta" title="单次请求包含你的指令、当前内容及前后文。当前聊天记录不会随请求发送。">
            {props.meta.backend === "dsh" ? "宿主模型" : "自配模型"} · {props.meta.model}
          </span>
        )}
        <button type="button" className="ds-btn" onClick={() => (streaming || done ? props.onAbort() : props.onClose())} title={streaming || done ? "关闭 (Esc / ⌘.)" : "关闭 (⌘.)"}>
          ×
        </button>
      </div>

      {!streaming && !done && (
        <div className="ds-cmdk-input">
          <input
            ref={inputRef}
            value={localInstruction}
            placeholder={
              mode === "edit"
                ? (isInsertion ? "描述要在此处插入的内容，如：补一段过渡 / 举一个具体例子" : "一句话指令，如：改得更学术凝练 / 降重 / 检查推导")
                : (isInsertion ? "结合当前位置上下文提问…" : "针对选中片段提问…")
            }
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              composingRef.current = false;
              const next = e.currentTarget.value;
              setLocalInstruction(next);
              props.onInstructionChange(next);
            }}
            onChange={(e) => {
              const next = e.target.value;
              setLocalInstruction(next);
              if (!composingRef.current) props.onInstructionChange(next);
            }}
            onKeyDown={onKeyDown}
          />
          <button type="button" className="ds-btn ds-btn-primary" disabled={!localInstruction.trim()} onClick={flushAndSubmit}>
            {mode === "edit" ? "生成" : "提问"}
            <kbd>↵</kbd>
          </button>
        </div>
      )}

      {!streaming && !done && (
        <div className="ds-cmdk-presets">
          {(mode === "edit" ? (isInsertion ? INSERT_PRESETS : EDIT_PRESETS[props.fileKind]) : ASK_PRESETS).map((p) => (
            <button
              key={p}
              type="button"
              className="ds-cmdk-chip"
              onClick={() => {
                setLocalInstruction(p);
                props.onInstructionChange(p);
              }}
            >
              {p}
            </button>
          ))}
        </div>
      )}

      {mode === "ask" && (streaming || done) && (
        <div className="ds-cmdk-answer ds-readonly">
          {streaming && buffer.length === 0 ? (
            <div className="ds-cmdk-status">
              <span className="ds-cmdk-cursor" aria-hidden="true" /> {props.thinking ? "模型思考中…" : "正在等待模型响应…"}
            </div>
          ) : (
            <>
              <MarkdownLite text={buffer} />
              {streaming && <span className="ds-cmdk-cursor" aria-hidden="true" />}
            </>
          )}
          <div className="ds-cmdk-actions">
            <button type="button" className="ds-btn" onClick={() => void navigator.clipboard?.writeText(buffer)}>
              复制回答
            </button>
            <button type="button" className="ds-btn" onClick={() => props.onInsertBelow(buffer)}>
              {isInsertion ? "插入此处" : "插入选区下方"}
            </button>
            <button type="button" className="ds-btn" onClick={() => props.onSaveAsComment(buffer)}>
              {isInsertion ? "存为此处批注" : "存为该选区批注"}
            </button>
            <button type="button" className="ds-btn" onClick={props.onClose}>
              关闭 <kbd>Esc</kbd>
            </button>
          </div>
        </div>
      )}

      {mode === "edit" && streaming && (
        <div className="ds-cmdk-status">
          <span className="ds-cmdk-cursor" aria-hidden="true" />{" "}
          {buffer.length === 0
            ? (props.thinking ? "模型思考中…" : "正在等待模型响应…")
            : (isInsertion ? `正在原地插入内容（已生成 ${buffer.length} 字）…` : `正在流式改写并对照（已生成 ${buffer.length} 字）…`)}{" "}
          <kbd>Esc</kbd> 放弃
        </div>
      )}
      {mode === "edit" && done && (
        <div className="ds-cmdk-status ds-cmdk-done">
          <span>已生成 {buffer.length} 字，审阅下方红绿 Diff：</span>
          <button type="button" className="ds-btn ds-btn-accept" onClick={props.onConfirm}>
            ✓ 采纳 <kbd>⌘↵</kbd>
          </button>
          <button type="button" className="ds-btn ds-btn-reject" onClick={props.onAbort}>
            ✕ 放弃 <kbd>Esc</kbd>
          </button>
        </div>
      )}
      {phase === "error" && (
        <div className="ds-cmdk-status ds-cmdk-error" role="alert">
          {props.error}
          {/* the instruction is kept: a failed request can simply be retried */}
          <button type="button" className="ds-btn" onClick={props.onRetry} title="用同一条指令再试一次">
            重试
          </button>
          <button type="button" className="ds-btn" onClick={props.onClose}>
            关闭
          </button>
        </div>
      )}
    </div>
  );
}
