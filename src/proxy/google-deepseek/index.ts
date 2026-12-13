import { CompatibilityError, deepSeekRequest } from './request.js';
import { googleBody, googleStream } from './response.js';
import type { MiddlewareHandler } from 'hono';

const LEGACY_MODELS = new Set([
  'gemini-3.8-flash',
  'gemini-3.7-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-pro-preview',
  'gemini-3-flash-preview',
]);
const PATH = /^\/v1\/google\/v1beta\/models\/([^/:]+):(generateContent|streamGenerateContent)$/;
export interface GoogleDeepSeekConfig {
  users: string;
  apiKey: string;
}

/** Only explicitly named legacy Dassi generation endpoints qualify for translation. */
export function legacyGoogleOperation(path: string): { model: string; streaming: boolean } | null {
  const match = PATH.exec(path);
  return match && LEGACY_MODELS.has(match[1])
    ? { model: match[1], streaming: match[2] === 'streamGenerateContent' }
    : null;
}

/** Empty disables, UUID list pilots, '*' switches all managed accounts server-side. */
export function compatibilityEnabled(users: string | undefined, userId: string): boolean {
  const list = (users ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  return list.includes('*') || (!!userId && list.includes(userId));
}

/** Bound client/provider JSON buffering, including chunked uploads with no Content-Length. */
export async function boundedJson(
  stream: ReadableStream<Uint8Array> | null,
  limit = 33_554_432,
): Promise<unknown> {
  if (!stream) throw new CompatibilityError('Missing JSON body');
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let body = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new CompatibilityError('JSON body exceeds compatibility limit');
      body += decoder.decode(value, { stream: true });
    }
    body += decoder.decode();
    try {
      return JSON.parse(body);
    } catch {
      throw new CompatibilityError('Invalid JSON body');
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

/** Prepare native DeepSeek bytes; never carry Gemini query strings or client credentials upstream. */
export async function compatibilityRequest(request: Request, apiKey: string, streaming: boolean) {
  return {
    url: new URL('https://api.deepseek.com/chat/completions'),
    headers: new Headers({
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
      'Accept-Encoding': 'identity',
    }),
    body: JSON.stringify(deepSeekRequest(await boundedJson(request.body), streaming)),
  };
}

/** Reject invalid compatibility inputs before they can claim a budget admission. */
export function googleDeepSeekMiddleware(config: GoogleDeepSeekConfig): MiddlewareHandler {
  return async (c, next) => {
    const operation = compatibilityEnabled(config.users, c.get('userId') as string)
      ? legacyGoogleOperation(c.req.path)
      : null;
    if (!operation) return next();
    if (c.req.method !== 'POST') return c.json({ error: 'Method not allowed' }, 405);
    if (!config.apiKey) return c.json({ error: 'Provider is not configured' }, 503);
    try {
      c.set(
        'googleDeepSeekRequest',
        await compatibilityRequest(c.req.raw, config.apiKey, operation.streaming),
      );
    } catch (error) {
      return compatibilityInputError(error);
    }
    await next();
  };
}

/** Stable input errors disclose neither provider credentials nor user content. */
export function compatibilityInputError(error: unknown): Response {
  const message = error instanceof CompatibilityError ? error.message : 'Unable to read request';
  return Response.json(
    { error: { code: 400, status: 'INVALID_ARGUMENT', message } },
    { status: 400 },
  );
}

/** Translate only the client branch. The independent usage branch remains native DeepSeek. */
export async function compatibilityResponse(
  stream: ReadableStream<Uint8Array>,
  model: string,
  streaming: boolean,
) {
  return streaming
    ? googleStream(stream, model)
    : new Response(JSON.stringify(googleBody(await boundedJson(stream, 4_194_304), model))).body!;
}
