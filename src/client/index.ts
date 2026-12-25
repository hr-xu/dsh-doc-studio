/**
 * dsh-doc-studio — DSH Web client half.
 *
 * Contract (docs/STEP0-CLIENT-CONTRACT.md):
 *  - Stage 1: `ctx.sidebarRightTabs.register({ id: 'dsh-doc-studio', kind: 'doc-studio' })`
 *    with NO `patterns` (zero hijack of the built-in `text` preview; callers open
 *    files explicitly via `openResource(addr, { kind: 'doc-studio' })`).
 *  - Stage 2: `ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name, key }, Body))`.
 *  - Composer hand-off via the session standard prop `inputActions.insertQuote(text, summary)`.
 *  - Workdir follows the tab's session: `sessionDirectory(ctx.sessions, sessionId)`.
 * All registrations live inside `apply` + `ctx.effect` (no module-level side effects).
 */
import { ReviewMenuIcon } from "./ReviewMenuIcon.js";
import { DocStudioBody } from "./DocStudioBody.js";
import { DocStudioTabTitle } from "./DocStudioTabTitle.js";
import { isDefaultOpenEnabled, subscribeDefaultOpen } from "./default-open.js";
import { parseFileAddress, sessionFileAddress } from "./dsh-compat.js";
import type { ClientContext, SidebarRightTabDefinition } from "./dsh-types.js";
import { en, NS, zh } from "./locale.js";
import { setRootContext } from "./root.js";
import { mountStyles } from "./styles.js";
import { isSupportedFile } from "@dsh-doc-studio/editor";

export const DOC_STUDIO_ID = "dsh-doc-studio";
export const DOC_STUDIO_KIND = "doc-studio";

/** Cordis plugin name (never a reserved `bot` / `local-*`). */
export const name = DOC_STUDIO_ID;

/** Browser services this plugin waits for (fiber `inject`). */
export const inject = ["slots", "locale", "sidebarRightTabs", "sidebarRight", "sessions", "conversation", "contextMenus"];

const DEFAULT_PATTERNS = ["*.md", "*.markdown", "*.tex"] as const;

export const tabDefinition = (
  t: (key: "tab.title" | "viewer.title" | "guide.title" | "guide.description") => string,
  claimDefault = false,
): SidebarRightTabDefinition => ({
  id: DOC_STUDIO_ID,
  kind: DOC_STUDIO_KIND,
  keepMounted: true,
  ...(claimDefault ? { patterns: DEFAULT_PATTERNS, priority: "extension" as const } : {}),
  canOpen: (address) => {
    const parsed = parseFileAddress(address);
    return parsed !== undefined && isSupportedFile(parsed.path);
  },
  title: (address) => {
    const parsed = parseFileAddress(address);
    if (!parsed) return t("tab.title");
    const base = parsed.path.slice(parsed.path.lastIndexOf("/") + 1);
    return `${base} · ${t("viewer.title")}`;
  },
  guide: [{ id: "open", order: 200, title: () => t("guide.title"), description: () => t("guide.description") }],
});

export function apply(ctx: ClientContext): void {
  setRootContext(ctx);
  const t = ctx.locale.bind(NS);

  // Styles first: every visual below (toolbar, Live Preview marker hiding, KaTeX) depends on them.
  mountStyles(ctx);
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), "dsh-doc-studio: dictionaries");

  ctx.effect(() => {
    let dispose = ctx.sidebarRightTabs.register(tabDefinition(t, isDefaultOpenEnabled()));
    const unsub = subscribeDefaultOpen((enabled) => {
      dispose();
      dispose = ctx.sidebarRightTabs.register(tabDefinition(t, enabled));
    });
    return () => {
      unsub();
      dispose();
    };
  }, "dsh-doc-studio: tab type");

  ctx.effect(
    () =>
      ctx.slots.inject("sidebar.right.pane.tab", () =>
        ctx.slots.register({ name: "sidebar.right.pane.tab", key: DOC_STUDIO_ID, locale: NS }, DocStudioBody),
      ),
    "dsh-doc-studio: body",
  );

  ctx.effect(
    () =>
      ctx.slots.inject("sidebar.right.pane.tab.title", () =>
        ctx.slots.register({ name: "sidebar.right.pane.tab.title", key: DOC_STUDIO_ID, locale: NS }, DocStudioTabTitle),
      ),
    "dsh-doc-studio: title",
  );

  const iconKey = "dsh-doc-studio.review";
  ctx.effect(() => ctx.slots.inject("contextMenu.icon", () =>
    ctx.slots.register({ name: "contextMenu.icon", key: iconKey }, ReviewMenuIcon)
  ), "dsh-doc-studio: review menu icon");

  // File context menu → open the file in Doc Studio (explicit kind; the builtin preview is untouched).
  ctx.effect(
    () =>
      ctx.contextMenus.register({
        id: "doc-studio.open",
        target: "file",
        order: 200,
        resolve: ({ sessionId, path }) => {
          if (!isSupportedFile(path)) return [];
          return [
            {
              id: "open",
              label: t("menu.open"),
              icon: { key: iconKey },
              run: () => {
                ctx.sidebarRight.openResource(sessionFileAddress(sessionId, path), { kind: DOC_STUDIO_KIND });
              },
            },
          ];
        },
      }),
    "dsh-doc-studio: file menu",
  );
}

export type { ClientContext };
