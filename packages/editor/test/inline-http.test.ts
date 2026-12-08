import { expect, it, vi } from 'vitest';
import { createHttpAdapter } from '../src/api.js';

it.each(['ask', 'edit'] as const)('sends the exact selected route and model in a %s request', async mode => {
  const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response('event: done\ndata: {"backend":"dsh","model":"shared/model","fullText":"ok"}\n\n'));
  const adapter = createHttpAdapter({ baseURI: 'http://localhost/', fetchImpl });
  const input = { mode, fileKind: 'md' as const, selection: '一天', instruction: '解释', prefixContext: '', suffixContext: '', provider: 'second-route', model: 'shared/model' };
  await adapter.streamInlineEdit(input, { onDelta: vi.fn() }, new AbortController().signal);
  expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body))).toEqual(input);
});

it('rejects an interrupted edit stream before partial text can be accepted as complete', async () => {
  const adapter = createHttpAdapter({ baseURI: 'http://localhost/', fetchImpl: async () => new Response('event: delta\ndata: {"text":"部分改写"}\n\n') });
  const onDone = vi.fn();
  const onDelta = vi.fn();
  const input = { mode: 'edit' as const, fileKind: 'md' as const, selection: '一天', instruction: '改成两天', prefixContext: '', suffixContext: '' };
  await expect(adapter.streamInlineEdit(input, { onDelta, onDone }, new AbortController().signal)).rejects.toThrow('模型回复中断');
  expect(onDelta).toHaveBeenCalledWith('部分改写');
  expect(onDone).not.toHaveBeenCalled();
});
