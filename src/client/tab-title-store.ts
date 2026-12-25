/**
 * Lightweight per-tab active document store so the `sidebar.right.pane.tab.title`
 * slot reflects in-tab document switches immediately (P0-1).
 */
const activeByTab = new Map<string, string | null>();
const dirtyTabs = new Set<string>();
const listenersByTab = new Map<string, Set<() => void>>();

export function getTabActiveFile(tabId: string): string | null | undefined {
  return activeByTab.get(tabId);
}

export function setTabDirty(tabId: string, dirty: boolean): void {
  if (dirty) dirtyTabs.add(tabId);
  else dirtyTabs.delete(tabId);
}

export function hasAnyDirtyTab(): boolean {
  return dirtyTabs.size > 0;
}

export function setTabActiveFile(tabId: string, file: string | null): void {
  if (activeByTab.get(tabId) === file) return;
  activeByTab.set(tabId, file);
  const set = listenersByTab.get(tabId);
  if (set) {
    for (const cb of set) {
      try {
        cb();
      } catch {
        // isolate subscriber errors
      }
    }
  }
}

export function clearTabActiveFile(tabId: string): void {
  dirtyTabs.delete(tabId);
  if (!activeByTab.has(tabId)) return;
  activeByTab.delete(tabId);
  const set = listenersByTab.get(tabId);
  if (set) {
    for (const cb of set) {
      try {
        cb();
      } catch {
        // isolate subscriber errors
      }
    }
  }
}

export function subscribeTabActiveFile(tabId: string, listener: () => void): () => void {
  let set = listenersByTab.get(tabId);
  if (!set) {
    set = new Set();
    listenersByTab.set(tabId, set);
  }
  set.add(listener);
  return () => {
    set!.delete(listener);
    if (set!.size === 0) listenersByTab.delete(tabId);
  };
}
