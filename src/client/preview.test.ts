import { describe, expect, it, vi } from 'vitest';
import type { ClientContext } from './dsh-types.js';
import { apply, DOC_STUDIO_ID, DOC_STUDIO_KIND, tabDefinition } from './index.js';
import { sessionFileAddress } from './dsh-compat.js';

vi.mock('./ReviewMenuIcon.js', () => ({ ReviewMenuIcon: () => null }));
vi.mock('./DocStudioBody.js', () => ({ DocStudioBody: () => null }));
vi.mock('@dsh-doc-studio/editor', () => ({ isSupportedFile: (name: string) => /\.(md|tex)$/i.test(name) }));

describe('parallel native preview and Doc Studio tabs', () => {
  it('keeps the host Markdown viewer and opens the requested file only on explicit review', () => {
    const slot = vi.fn(() => () => {});
    const viewer = vi.fn();
    const openResource = vi.fn();
    const menu = vi.fn<ClientContext['contextMenus']['register']>(() => () => {});
    const tab = vi.fn(() => () => {});
    const context = {
      effect: (cb: () => unknown) => cb(), slots: { inject: (_: string, cb: () => unknown) => cb(), register: slot },
      locale: { register: () => () => {}, bind: () => (k: string) => k }, sidebarRight: { openResource },
      documentPreviews: { register: viewer }, sidebarRightTabs: { register: tab }, contextMenus: { register: menu },
    };
    apply(context as unknown as ClientContext);
    expect(viewer).not.toHaveBeenCalled();
    expect(tab.mock.calls[0]).toEqual([expect.objectContaining({ kind: DOC_STUDIO_KIND })]);
    expect(tabDefinition(k => k).patterns).toBeUndefined();
    expect(slot).toHaveBeenCalledTimes(2);
    expect(slot).toHaveBeenCalledWith(expect.objectContaining({ name: 'sidebar.right.pane.tab', key: DOC_STUDIO_ID }), expect.any(Function));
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
