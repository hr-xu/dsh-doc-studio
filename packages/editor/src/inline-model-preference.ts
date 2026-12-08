/**
 * The model the human picked for Cmd+K (ask and edit share it). `null` means "跟随宿主".
 * Kept in the browser's local web storage; a blocked or full storage never breaks the feature.
 */
import type { InlineModelRef } from "./types.js";

const KEY = "dsh-doc-studio.inline-model";

export type InlineModelPreference = InlineModelRef | null;

type Reader = { getItem(key: string): string | null };
type Writer = { setItem(key: string, value: string): void; removeItem(key: string): void };

function defaultReader(): Reader | undefined {
  try {
    return typeof window !== "undefined" ? (window.localStorage as unknown as Reader) : undefined;
  } catch {
    return undefined;
  }
}

export function loadInlineModelPreference(reader: Reader | null | undefined = defaultReader()): InlineModelPreference {
  try {
    const raw = reader?.getItem(KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<InlineModelRef>;
    if (typeof parsed.provider === "string" && typeof parsed.model === "string" && parsed.provider && parsed.model) return { provider: parsed.provider, model: parsed.model };
    return null;
  } catch {
    return null;
  }
}

export function saveInlineModelPreference(value: InlineModelPreference, writer: Writer | null | undefined = defaultReader() as Writer | undefined): boolean {
  try {
    if (value) writer?.setItem(KEY, JSON.stringify({ provider: value.provider, model: value.model }));
    else writer?.removeItem(KEY);
    return true;
  } catch {
    return false;
  }
}

const preferenceListeners = new Set<(next: InlineModelPreference) => void>();

export function updateSharedModel(value: InlineModelPreference): void {
  saveInlineModelPreference(value);
  for (const listener of preferenceListeners) listener(value);
}

export function observeSharedModel(listener: (next: InlineModelPreference) => void): () => void {
  const changed = (event: StorageEvent) => {
    if (event.key === KEY || event.key === null) listener(loadInlineModelPreference());
  };
  preferenceListeners.add(listener);
  window.addEventListener('storage', changed);
  return () => { preferenceListeners.delete(listener); window.removeEventListener('storage', changed); };
}

export function sameModel(a: InlineModelRef | null | undefined, b: InlineModelRef | null | undefined): boolean {
  return !!a && !!b && a.provider === b.provider && a.model === b.model;
}

/** Display text of a route: the host label plus `provider/model`. */
export function modelLabel(m: InlineModelRef): string {
  const route = `${m.provider}/${m.model}`;
  return m.label && m.label !== route ? `${m.label} · ${route}` : route;
}
