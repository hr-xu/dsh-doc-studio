/**
 * Shared preference controlling whether Doc Studio claims left-click on `.md` / `.tex`
 * files in DSH's file tree & chat citations (`patterns` + `priority: "extension"`).
 *
 * Defaults to `false` (opt-in via the `···` menu so upgrades never silently change
 * existing users' left-click preview behavior).
 */
const STORAGE_KEY = "dsh-doc-studio:default-open";
const listeners = new Set<(enabled: boolean) => void>();

export function isDefaultOpenEnabled(): boolean {
  try {
    if (typeof localStorage === "undefined") return false;
    return localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function setDefaultOpenEnabled(enabled: boolean): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(STORAGE_KEY, enabled ? "1" : "0");
    }
  } catch {
    // ignore storage restrictions
  }
  for (const listener of listeners) {
    try {
      listener(enabled);
    } catch {
      // isolate listener errors
    }
  }
}

export function subscribeDefaultOpen(listener: (enabled: boolean) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
