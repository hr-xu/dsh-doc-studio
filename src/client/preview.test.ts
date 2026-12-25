import { describe, expect, it, vi } from 'vitest';
import type { ClientContext } from './dsh-types.js';
import { isDefaultOpenEnabled, setDefaultOpenEnabled } from './default-open.js';
import { apply, DOC_STUDIO_ID, DOC_STUDIO_KIND, tabDefinition } from './index.js';
import { sessionFileAddress } from './dsh-compat.js';
import { clearTabActiveFile, getTabActiveFile, hasAnyDirtyTab, setTabActiveFile, setTabDirty } from './tab-title-store.js';

vi.mock('./ReviewMenuIcon.js', () => ({ ReviewMenuIcon: () => null }));
vi.mock('./DocStudioBody.js', () => ({ DocStudioBody: () => null }));
vi.mock('./DocStudioTabTitle.js', () => ({ DocStudioTabTitle: () => null }));
vi.mock('@dsh-doc-studio/editor', () => ({ isSupportedFile: (name: string) => /\.(md|markdown|tex)$/i.test(name) }));

describe('gentle default takeover and native preview coexistence', () => {
  it('defaults to explicit-only (no silent hijack), supports opt-in takeover, and registers dynamic tab title slot', () => {
    expect(isDefaultOpenEnabled()).toBe(false);
    const slot = vi.fn(() => () => {});
    const viewer = vi.fn();
    const openResource = vi.fn();
    const menu = vi.fn<ClientContext['contextMenus']['register']>(() => () => {});
    const tabDispose = vi.fn();
    const tab = vi.fn(() => tabDispose);
    const context = {
      effect: (cb: () => unknown) => cb(), slots: { inject: (_: string, cb: () => unknown) => cb(), register: slot },
      locale: { register: () => () => {}, bind: () => (k: string) => k }, sidebarRight: { openResource },
      documentPreviews: { register: viewer }, sidebarRightTabs: { register: tab }, contextMenus: { register: menu },
    };
    apply(context as unknown as ClientContext);
    expect(viewer).not.toHaveBeenCalled();
    // Default OFF: no patterns hijacking native preview
    expect(tab.mock.calls[0]).toEqual([expect.objectContaining({ kind: DOC_STUDIO_KIND })]);
    expect(tabDefinition(k => k).patterns).toBeUndefined();
    expect(tabDefinition(k => k, false).canOpen?.(sessionFileAddress('s', '报告 A.md'))).toBe(true);

    // Opt-in toggle ON -> re-registers with patterns + extension priority
    setDefaultOpenEnabled(true);
    expect(tabDispose).toHaveBeenCalledTimes(1);
    expect(tab.mock.calls[1]).toEqual([
      expect.objectContaining({ kind: DOC_STUDIO_KIND, patterns: ['*.md', '*.markdown', '*.tex'], priority: 'extension' }),
    ]);
    setDefaultOpenEnabled(false);

    // Body + Title + Context menu icon = 3 slots
    expect(slot).toHaveBeenCalledTimes(3);
    expect(slot).toHaveBeenCalledWith(expect.objectContaining({ name: 'sidebar.right.pane.tab', key: DOC_STUDIO_ID }), expect.any(Function));
    expect(slot).toHaveBeenCalledWith(expect.objectContaining({ name: 'sidebar.right.pane.tab.title', key: DOC_STUDIO_ID }), expect.any(Function));

    // Per-tab dynamic title & dirty aggregation store tracks in-tab switches cleanly
    setTabActiveFile('t1', 'paper/intro.tex');
    expect(getTabActiveFile('t1')).toBe('paper/intro.tex');
    setTabDirty('t1', true);
    expect(hasAnyDirtyTab()).toBe(true);
    clearTabActiveFile('t1');
    expect(getTabActiveFile('t1')).toBeUndefined();
    expect(hasAnyDirtyTab()).toBe(false);

    const entry = menu.mock.calls[0]![0];
    const action = entry.resolve({ sessionId: 's', path: '报告 A.md' })[0]!;
    expect(action.icon?.key).toBe('dsh-doc-studio.review');
    expect(slot).toHaveBeenCalledWith({ name: 'contextMenu.icon', key: action.icon!.key }, expect.any(Function));
    expect(entry.resolve({ sessionId: 's', path: 'paper.tex' })).toHaveLength(1);
    expect(entry.resolve({ sessionId: 's', path: 'plugin.tgz' })).toEqual([]);
    action.run();
    expect(openResource).toHaveBeenCalledWith(sessionFileAddress('s', '报告 A.md'), {kind: DOC_STUDIO_KIND});
  });
});
