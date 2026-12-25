/**
 * `sidebar.right.pane.tab.title` slot component for Doc Studio.
 * Keeps the DSH tab chip title synchronized when the user switches documents in-place
 * inside a single tab via the floating vertical workbench sidebar.
 */
import { useSyncExternalStore } from "react";
import type { SidebarRightTabInfo } from "./dsh-types.js";
import { getTabActiveFile, subscribeTabActiveFile } from "./tab-title-store.js";

export interface DocStudioTabTitleProps {
  useTabInfo(): SidebarRightTabInfo;
  t(key: string): string;
}

export function DocStudioTabTitle({ useTabInfo, t }: DocStudioTabTitleProps) {
  const { tab } = useTabInfo();
  const activeFile = useSyncExternalStore(
    (cb) => subscribeTabActiveFile(tab.id, cb),
    () => getTabActiveFile(tab.id),
    () => undefined,
  );
  if (activeFile) {
    const base = activeFile.slice(activeFile.lastIndexOf("/") + 1);
    return <>{`${base} · ${t("viewer.title")}`}</>;
  }
  return <>{tab.title}</>;
}
