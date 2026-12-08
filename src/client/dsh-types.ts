/**
 * Minimal, non-invasive local declarations of the DSH client surfaces this
 * plugin touches. They mirror upstream types (cited per item) because the
 * `@deepseek-ai/*` packages are peerDependencies `"*"` and are not installed
 * at build time. Replace with real package types once they are available.
 */
import type { ComposerPointer, DocStudioAdapter } from "@dsh-doc-studio/editor";

/** ObservableSnapshot — packages/client/store: `{ getSnapshot(), subscribe(listener) }`. */
export interface ObservableSnapshot<T> {
  getSnapshot(): T;
  subscribe(listener: () => void): () => void;
}

export type SessionId = string;

/** packages/client/ui-conversation/src/client/contract/input.ts#InputActions */
export interface InputActions {
  insertQuote(text: string, summary?: QuoteSummary): boolean;
  captureInsertion(): { start: number; end: number; draftRev: number };
  insertText(text: string, span: { start: number; end: number; draftRev: number }): boolean;
  setDraft(text: string): void;
  submit(): void;
}

/** packages/client/ui-primitives/src/client/QuotePreview.tsx#QuoteSummary */
export interface QuoteSummary {
  label: string;
  title: string;
  detail?: string;
  body: string;
}

/** packages/client/ui-conversation/src/client/contract/input.ts#SessionInput (subset) */
export interface SessionInput {
  insertQuote(text: string, summary?: QuoteSummary): boolean;
  focus(): void;
  notify(level: "info" | "error", text: string): void;
}

/** packages/api/session-controller/src/client/sessions/service.ts#SessionBinding (subset) */
export interface SessionBinding {
  sessionId: SessionId;
  session?: { projections?: { faceOf(key: string): { getSnapshot(): unknown } } };
  ctx: ClientContext;
}

export interface SessionSummary {
  id: SessionId;
  cwd?: string;
  projectionValues?: Record<string, unknown>;
  retainedBy?: Record<string, number | undefined>;
}

export interface SessionListState {
  ids: SessionId[];
  byId: Record<SessionId, SessionSummary>;
  projectionsBySession: Readonly<Record<SessionId, { values?: Record<string, unknown> }>>;
}

/** packages/api/session-controller/src/client/contract/sessions.ts#ISessions (subset) */
export interface Sessions {
  list: ObservableSnapshot<SessionListState>;
  binding(id: SessionId): SessionBinding | undefined;
  retainInfo(id: SessionId): ObservableSnapshot<{ referenceCount: number; retainedBy: Readonly<Partial<Record<string, number>>> }>;
}

/** ui-conversation service face (subset). */
export interface Conversation {
  input: { for(actx: ClientContext): SessionInput };
}

/** packages/client/ui-sidebar-right/src/client/tab-registry.ts#SidebarRightTabDefinition */
export interface SidebarRightTabDefinition {
  id: string;
  kind: string;
  multiple?: boolean;
  keepMounted?: boolean;
  patterns?: readonly string[];
  priority?: "extension" | "builtin" | "fallback";
  canOpen?: (address: string) => boolean;
  title: (address: string) => string;
  guide?: readonly {
    commandId?: string;
    id: string;
    order: number;
    title: () => string;
    description?: () => string;
    icon?: unknown;
  }[];
}

export interface SidebarRightTabRegistry {
  register(definition: SidebarRightTabDefinition): () => void;
}

/** packages/client/ui-sidebar-right/src/client/service.ts#ISidebarRight (subset) */
export interface SidebarRight {
  mounted: ObservableSnapshot<SessionId | undefined>;
  openResource(address: string, options?: { kind?: string; params?: Record<string, unknown>; destination?: "sidebar" | "float" }): void;
  openTab(kind: string, options?: { params?: Record<string, unknown> }): void;
}

/** contract/slots.ts#SidebarRightTabInfo (subset) */
export interface TabRecord {
  id: string;
  kind: string;
  title: string;
  contentId: string;
}

export interface SidebarRightTabInfo {
  sidebar: { expanded: boolean; fullscreen: boolean };
  panel: { id: string; isFloating: boolean };
  tab: TabRecord & {
    visible: boolean;
    navigation: { address: string; params: unknown; revision: number };
    signal: AbortSignal;
  };
}

export interface ClientContext {
  inject(services: string[], setup: (scope: ClientContext) => void): unknown;
  effect<T>(setup: () => T | (() => void), label?: string): T;
  slots: {
    inject(name: string, factory: () => () => void): () => void;
    register(options: { name: string; key?: string; id?: string; order?: number; locale?: string; inject?: (...args: never[]) => Record<string, unknown> }, component: unknown): () => void;
  };
  locale: {
    register(ns: string, dicts: Record<string, Record<string, string>>): () => void;
    bind(ns: string): (key: string) => string;
  };
  sidebarRightTabs: SidebarRightTabRegistry;
  sidebarRight: SidebarRight;
  sessions: Sessions;
  conversation: Conversation;
  contextMenus: {
    register(entry: {
      id: string;
      target: string;
      order?: number;
      resolve: (target: { sessionId: SessionId; path: string }) => Array<{ id: string; label: string; icon?: { key: string }; disabled?: boolean; run: () => void }>;
    }): () => void;
  };
}

/** Props the `sidebar.right.pane.tab` body receives (session scope + ui-conversation). */
export interface DocStudioBodyProps {
  useTabInfo(): SidebarRightTabInfo;
  sessionId: SessionId;
  inputActions: InputActions;
  t(key: string): string;
}

export type { ComposerPointer, DocStudioAdapter };
