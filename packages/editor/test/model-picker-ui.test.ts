import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { ModelPicker } from '../src/components/CmdKPanel.js';

it('offers both following the host and pinning the model that happens to be its default today', () => {
  const current = { provider: 'route', model: 'vendor/model' };
  const html = renderToStaticMarkup(createElement(ModelPicker, { current, value: current, models: [current], loading: false, error: null, onChange: vi.fn(), onRetry: vi.fn() }));
  expect(html).toContain('跟随宿主');
  expect(html.match(/<option\b/g)).toHaveLength(2);
  expect(html).not.toMatch(/<option value="" selected/);
});
