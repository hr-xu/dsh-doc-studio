import { expect, it, vi } from 'vitest';
import { createHttpAdapter, HttpError } from '../src/api.js';

it('parses structured 409 VERSION_CONFLICT errors from POST endpoints without dumping currentContent into message', async () => {
  const bigBody = '很长的正文内容'.repeat(200);
  const fetchImpl = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          ok: false,
          error: {
            code: 'VERSION_CONFLICT',
            message: 'a.md changed on disk since it was loaded',
            details: { file: 'a.md', currentHash: 'abc', currentContent: bigBody },
          },
        }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      ),
  );
  const adapter = createHttpAdapter({ baseURI: 'http://localhost/', fetchImpl });
  let caught: unknown;
  try {
    await adapter.saveDoc('/w', 'a.md', 'local', { expectedHash: 'old' });
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(HttpError);
  const httpErr = caught as HttpError;
  expect(httpErr.status).toBe(409);
  expect(httpErr.code).toBe('VERSION_CONFLICT');
  expect(httpErr.message).toBe('doc-studio 409: a.md changed on disk since it was loaded');
  expect(httpErr.message).not.toContain('很长的正文内容');
  expect(httpErr.details?.currentContent).toBe(bigBody);
});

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
