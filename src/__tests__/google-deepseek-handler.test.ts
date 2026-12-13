import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { SignJWT } from 'jose';
import { createAuthMiddleware } from '../auth/jwt.js';
import { budgetMiddleware } from '../billing/budget.js';
import { revokeUser } from '../billing/run-admission.js';
import { modelAllowlistMiddleware } from '../proxy/model-allowlist.js';
import { proxyHandler } from '../proxy/handler.js';
import { googleDeepSeekMiddleware } from '../proxy/google-deepseek/index.js';
import { getUserBudget, recordUsage } from '../db/queries.js';

vi.mock('../db/queries.js', () => ({
  getUserBudget: vi.fn(),
  recordUsage: vi.fn().mockResolvedValue('charged'),
}));
const prompt = { contents: [{ role: 'user', parts: [{ text: 'Hello' }] }] };
const completion = {
  model: 'deepseek-flash',
  choices: [{ index: 0, message: { content: 'OK' }, finish_reason: 'stop' }],
  usage: {
    prompt_tokens: 1000,
    completion_tokens: 100,
    prompt_cache_hit_tokens: 700,
    completion_tokens_details: { reasoning_tokens: 60 },
  },
};
const secret = new TextEncoder().encode('test-compat-jwt-secret');
let token: string;
const upstream = vi.fn<typeof fetch>();

function app(users = '*') {
  const a = new Hono();
  a.all(
    '/v1/google/*',
    createAuthMiddleware(secret),
    modelAllowlistMiddleware('google', users),
    googleDeepSeekMiddleware({ users, apiKey: 'deepseek-secret' }),
    budgetMiddleware,
    proxyHandler('google', {
      apiKey: 'google-secret',
      googleDeepSeek: { users, apiKey: 'deepseek-secret' },
    }),
  );
  return a;
}
function request(
  a = app(),
  streaming = false,
  body: unknown = prompt,
  model = 'gemini-3.8-flash',
  credential = token,
) {
  return a.request(
    `/v1/google/v1beta/models/${model}:${streaming ? 'streamGenerateContent' : 'generateContent'}?alt=sse&key=evil`,
    {
      method: 'POST',
      body: JSON.stringify(body),
      headers: {
        'x-goog-api-key': credential,
        'Content-Type': 'application/json',
        Cookie: 'private-cookie',
        'x-dassi-run-id': 'test-compat-run',
      },
    },
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  revokeUser('compat-user');
  token = await new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject('compat-user')
    .setExpirationTime('1h')
    .sign(secret);
  vi.stubGlobal('fetch', upstream);
  vi.mocked(getUserBudget).mockResolvedValue({
    budget: 10,
    spend: 0,
    planBase: 10,
    memberBlocked: false,
    strictFreeBudget: false,
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('managed Gemini -> DeepSeek HTTP boundary', () => {
  it.each([true, false])(
    'uses only DeepSeek and charges original native usage once (stream=%s)',
    async (streaming) => {
      upstream.mockImplementationOnce(async (url, init) => {
        expect(String(url)).toBe('https://api.deepseek.com/chat/completions');
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBe('Bearer deepseek-secret');
        for (const name of ['x-goog-api-key', 'cookie', 'x-dassi-run-id'])
          expect(headers.has(name)).toBe(false);
        expect(JSON.parse(await new Response(init?.body).text())).toMatchObject({
          model: 'deepseek-flash',
          stream: streaming,
        });
        const output = streaming
          ? `data: ${JSON.stringify({ model: completion.model, choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: 'stop' }] })}\n\n` +
            `data: ${JSON.stringify({ model: completion.model, choices: [], usage: completion.usage })}\n\ndata: [DONE]\n\n`
          : JSON.stringify(completion);
        return new Response(output, {
          headers: {
            'content-type': streaming ? 'text/event-stream' : 'application/json',
            'content-length': '123',
            'content-encoding': 'identity',
            'set-cookie': 'secret',
          },
        });
      });
      const response = await request(app(), streaming);
      expect(response.status).toBe(200);
      const output = await response.text();
      expect(output).toContain('gemini-3.8-flash');
      expect(output).toContain('OK');
      expect(response.headers.has('content-length')).toBe(false);
      expect(response.headers.has('set-cookie')).toBe(false);
      expect(output).not.toContain('secret');
      await vi.waitFor(() => expect(recordUsage).toHaveBeenCalledOnce());
      expect(recordUsage).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'deepseek',
          model: 'deepseek-flash',
          inputTokens: 1000,
          outputTokens: 100,
          cachedInputTokens: 700,
          costMicroUsd: 574,
        }),
      );
      expect(upstream).toHaveBeenCalledOnce();
    },
  );

  it('enables retired Pro only for the pilot and preserves native Google when disabled', async () => {
    upstream.mockResolvedValue(
      new Response(JSON.stringify(completion), {
        headers: { 'content-type': 'application/json' },
      }),
    );
    expect(
      (await request(app('compat-user'), false, prompt, 'gemini-3.1-pro-preview')).status,
    ).toBe(200);
    expect(
      (await request(app('another-user'), false, prompt, 'gemini-3.1-pro-preview')).status,
    ).toBe(403);
    expect(upstream).toHaveBeenCalledOnce();
    upstream.mockResolvedValueOnce(new Response('{}'));
    await request(app(''), false);
    expect(String(upstream.mock.calls[1][0])).toContain('generativelanguage.googleapis.com');
  });

  it('rejects unknown models, unsupported data and malformed JSON before provider I/O', async () => {
    expect((await request(app(), false, prompt, 'arbitrary-expensive-model')).status).toBe(403);
    expect((await request(app(), false, { contents: [] })).status).toBe(400);
    const bad = await app().request('/v1/google/v1beta/models/gemini-3.8-flash:generateContent', {
      method: 'POST',
      body: '{bad',
      headers: { 'x-goog-api-key': token },
    });
    expect(bad.status).toBe(400);
    expect(getUserBudget).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it('retains authentication, budget and mandatory database failure checks', async () => {
    expect((await request(app(), false, prompt, 'gemini-3.8-flash', 'invalid')).status).toBe(401);
    vi.mocked(getUserBudget).mockResolvedValueOnce({
      budget: 0,
      spend: 0,
      planBase: 0,
      memberBlocked: false,
      strictFreeBudget: true,
    });
    expect((await request()).status).toBe(402);
    vi.mocked(getUserBudget).mockRejectedValueOnce(new Error('database unavailable'));
    expect((await request()).status).toBe(503);
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([402, 429, 500])(
    'returns upstream failure without Google fallback or billable output (%s)',
    async (status) => {
      upstream.mockResolvedValueOnce(new Response('{"private":"secret"}', { status }));
      const response = await request();
      expect(response.status).toBe(status);
      expect(await response.text()).not.toContain('secret');
      expect(upstream).toHaveBeenCalledOnce();
      expect(recordUsage).not.toHaveBeenCalled();
    },
  );

  it('aborts upstream if non-streaming conversion fails after headers', async () => {
    let signal: AbortSignal | null | undefined;
    upstream.mockImplementationOnce(async (_url, init) => {
      signal = init?.signal;
      return new Response('x'.repeat(4_194_305), {
        headers: { 'content-type': 'application/json' },
      });
    });
    const response = await request();
    expect(response.status).toBe(502);
    expect(signal?.aborted).toBe(true);
    expect(recordUsage).not.toHaveBeenCalled();
  });

  it('does not follow upstream redirects with credentials', async () => {
    upstream.mockResolvedValueOnce(
      new Response(null, {
        status: 307,
        headers: { location: 'https://evil.test' },
      }),
    );
    expect((await request()).status).toBe(502);
    expect(upstream).toHaveBeenCalledOnce();
    expect(upstream.mock.calls[0][1]?.redirect).toBe('manual');
  });

  it('cancels upstream once when a legacy client disconnects, without fabricating a charge', async () => {
    let aborted = 0;
    upstream.mockImplementationOnce(
      async (_url, init) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(
                new TextEncoder().encode(
                  'data: {"model":"deepseek-flash","choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n',
                ),
              );
              init?.signal?.addEventListener(
                'abort',
                () => {
                  aborted++;
                  c.error(new Error('Canceled'));
                },
                { once: true },
              );
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    );
    const response = await request(app(), true);
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('partial');
    await reader.cancel();
    await vi.waitFor(() => expect(aborted).toBe(1));
    expect(recordUsage).not.toHaveBeenCalled();
  });
});
