/**
 * Local comment-draft controller (Feishu/Notion flow): picking「💬 批注」only opens a
 * draft; nothing is sent until the human submits non-empty text with Enter.
 * Esc / cancel discards the draft with zero requests — an empty body can never
 * reach the backend (which rejects it with 400).
 */
import type { ResolvedRange, TextQuoteAnchor } from "./types.js";

export interface PendingDraft {
  anchor: TextQuoteAnchor;
  range: ResolvedRange;
  /** The quoted text (shown as the card excerpt). */
  text: string;
}

export interface DraftControllerDeps {
  /** Persist the draft (only called with trimmed non-empty text). */
  addComment(input: { anchor: TextQuoteAnchor; range: ResolvedRange; body: string }): Promise<void>;
  /** Notify the UI whenever `draft`, `submitting` or `error` change. */
  onChange?(state: DraftSnapshot): void;
}

export interface DraftSnapshot {
  draft: PendingDraft | null;
  text: string;
  submitting: boolean;
  error: string | null;
}

export class CommentDraftController {
  private state: DraftSnapshot = { draft: null, text: "", submitting: false, error: null };
  constructor(private readonly deps: DraftControllerDeps) {}

  get snapshot(): DraftSnapshot {
    return this.state;
  }

  private set(patch: Partial<DraftSnapshot>): void {
    this.state = { ...this.state, ...patch };
    this.deps.onChange?.(this.state);
  }

  /** Open a draft for a selection. */
  start(anchor: TextQuoteAnchor, range: ResolvedRange): void {
    this.set({ draft: { anchor, range, text: anchor.exact }, text: "", error: null, submitting: false });
  }

  /** Typing (notifies listeners). */
  updateText(text: string): void {
    if (!this.state.draft) return;
    this.set({ text });
  }

  /**
   * Silent text sync used by leaf inputs (`DraftCard`) so keystrokes and Chinese IME
   * composition never trigger top-level workbench re-renders or editor dispatches.
   */
  setTextSilent(text: string): void {
    if (!this.state.draft) return;
    this.state = { ...this.state, text };
  }

  /** Esc / cancel: discard without any request. Returns true when a draft was discarded. */
  cancel(): boolean {
    if (!this.state.draft) return false;
    this.set({ draft: null, text: "", error: null, submitting: false });
    return true;
  }

  get canSubmit(): boolean {
    return this.state.draft !== null && this.state.text.trim().length > 0 && !this.state.submitting;
  }

  /** Enter / ⌘Enter / [发送]: persist when the text is non-empty. Returns the created draft or null. */
  async submit(overrideText?: string): Promise<PendingDraft | null> {
    if (overrideText !== undefined && this.state.draft) {
      this.state = { ...this.state, text: overrideText };
    }
    const body = this.state.text.trim();
    const draft = this.state.draft;
    if (!draft || body.length === 0 || this.state.submitting) return null;
    this.set({ submitting: true, error: null });
    try {
      await this.deps.addComment({ anchor: draft.anchor, range: draft.range, body });
      this.set({ draft: null, text: "", submitting: false, error: null });
      return draft;
    } catch (error) {
      this.set({ submitting: false, error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }

  /** IME composition (Chinese pinyin: Enter picks a candidate, Esc cancels candidates) must never trigger actions. */
  static isComposing(event: { isComposing?: boolean; keyCode?: number; nativeEvent?: { isComposing?: boolean } }): boolean {
    return event.isComposing === true || event.keyCode === 229 || event.nativeEvent?.isComposing === true;
  }

  /** Whether an event originated inside a text-entry control where Esc must remain 100% reserved for IME. */
  static isTextInputTarget(target: EventTarget | null | undefined): boolean {
    if (!target || typeof target !== "object") return false;
    const el = target as { tagName?: string; type?: string; isContentEditable?: boolean };
    const tag = el.tagName?.toUpperCase();
    if (tag === "TEXTAREA") return true;
    if (tag === "INPUT") {
      const type = (el.type ?? "text").toLowerCase();
      return !["button", "submit", "reset", "checkbox", "radio", "range", "color", "file"].includes(type);
    }
    return el.isContentEditable === true;
  }

  /** Explicit cancel shortcut (⌘. / Ctrl+.) that never collides with Chinese IME Esc candidate dismissal. */
  static isCancelShortcut(event: {
    key?: string;
    code?: string;
    metaKey?: boolean;
    ctrlKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
    isComposing?: boolean;
    keyCode?: number;
    nativeEvent?: { isComposing?: boolean };
  }): boolean {
    if (CommentDraftController.isComposing(event)) return false;
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return false;
    return event.key === "." || event.code === "Period";
  }

  /** Whether a key should be handled by the draft card. Esc is intentionally never bound inside inputs. */
  static keyAction(
    event: {
      key: string;
      code?: string;
      shiftKey: boolean;
      metaKey: boolean;
      ctrlKey: boolean;
      altKey?: boolean;
      isComposing?: boolean;
      keyCode?: number;
      nativeEvent?: { isComposing?: boolean };
    },
    hasDraft: boolean,
  ): "submit" | "cancel" | "newline" | null {
    if (!hasDraft) return null;
    if (CommentDraftController.isComposing(event)) return null;
    if (CommentDraftController.isCancelShortcut(event)) return "cancel";
    if (event.key === "Escape") return null;
    if (event.key === "Enter" && !event.shiftKey && (event.metaKey || event.ctrlKey)) return "submit";
    if (event.key === "Enter" && !event.shiftKey && !event.metaKey && !event.ctrlKey) return "submit";
    if (event.key === "Enter" && event.shiftKey) return "newline";
    return null;
  }
}
