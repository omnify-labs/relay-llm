import { describe, expect, it } from 'vitest';
import { deepSeekRequest } from '../proxy/google-deepseek/request.js';
import { googleBody, googleStream } from '../proxy/google-deepseek/response.js';
import {
  boundedJson,
  compatibilityEnabled,
  legacyGoogleOperation,
} from '../proxy/google-deepseek/index.js';

const prompt = { contents: [{ role: 'user', parts: [{ text: 'Hello' }] }] };
const completion = {
  model: 'deepseek-flash',
  choices: [
    {
      index: 0,
      message: { content: 'Hello', reasoning_content: 'Think' },
      finish_reason: 'stop',
    },
  ],
  usage: {
    prompt_tokens: 100,
    completion_tokens: 20,
    prompt_cache_hit_tokens: 50,
    completion_tokens_details: { reasoning_tokens: 8 },
  },
};
const event = (value: unknown) => `data: ${JSON.stringify(value)}\r\n\r\n`;
async function translated(text: string, chunkSize = 1): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (let at = 0; at < bytes.length; at += chunkSize)
        c.enqueue(bytes.slice(at, at + chunkSize));
      c.close();
    },
  });
  return new Response(googleStream(stream, 'gemini-3.8-flash')).text();
}

describe('legacy request conversion', () => {
  it('does not turn Gemini disabled/minimal thinking into enabled DeepSeek thinking', () => {
    expect(
      deepSeekRequest(
        { ...prompt, generationConfig: { thinkingConfig: { thinkingLevel: 'MINIMAL' } } },
        false,
      ).thinking,
    ).toEqual({ type: 'disabled' });
    expect(
      deepSeekRequest(
        {
          ...prompt,
          generationConfig: { thinkingConfig: { includeThoughts: true, thinkingLevel: 'LOW' } },
        },
        false,
      ).thinking,
    ).toEqual({ type: 'enabled' });
  });
  it('uses the same native DeepSeek model for all legacy aliases', () => {
    for (const model of [
      'gemini-3.8-flash',
      'gemini-3.6-flash',
      'gemini-3.1-pro-preview',
      'gemini-3.5-flash-lite',
    ])
      expect(
        legacyGoogleOperation(`/v1/google/v1beta/models/${model}:generateContent`)?.model,
      ).toBe(model);
    expect(legacyGoogleOperation('/v1/google/v1beta/models/unknown:generateContent')).toBeNull();
    expect(legacyGoogleOperation('/v1/google/v1beta/models/gemini-3.8-flash:delete')).toBeNull();
    expect(
      legacyGoogleOperation('/v1/google/v1beta/models/gemini-3.8-flash:generateContent/extra'),
    ).toBeNull();
    expect(deepSeekRequest(prompt, true)).toMatchObject({
      model: 'deepseek-flash',
      stream: true,
      stream_options: { include_usage: true },
    });
  });

  it('supports disabled, pilot and global routing without substring user matches', () => {
    expect(compatibilityEnabled('', 'user')).toBe(false);
    expect(compatibilityEnabled('other,user-2', 'user')).toBe(false);
    expect(compatibilityEnabled('other, user ', 'user')).toBe(true);
    expect(compatibilityEnabled('*', 'user')).toBe(true);
  });

  it('maps system, screenshots, generation settings and tool schemas', () => {
    const result = deepSeekRequest(
      {
        ...prompt,
        systemInstruction: { parts: [{ text: 'System' }] },
        contents: [
          {
            role: 'user',
            parts: [{ text: 'Describe' }, { inlineData: { mimeType: 'image/png', data: 'abc' } }],
          },
        ],
        generationConfig: {
          maxOutputTokens: 123,
          topP: 0.9,
          temperature: 0.2,
          stopSequences: ['END'],
        },
        tools: [
          {
            functionDeclarations: [
              {
                name: 'browser',
                parameters: {
                  type: 'OBJECT',
                  properties: {
                    target: { type: 'STRING', nullable: true },
                    items: { type: 'ARRAY', items: { type: 'INTEGER' } },
                  },
                },
              },
            ],
          },
        ],
      },
      false,
    );
    expect(result.messages).toEqual([
      { role: 'system', content: 'System' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Describe' },
          {
            type: 'image_url',
            image_url: { url: 'data:image/png;base64,abc' },
          },
        ],
      },
    ]);
    expect(result).toMatchObject({
      max_tokens: 123,
      top_p: 0.9,
      temperature: 0.2,
      stop: ['END'],
      tools: [
        {
          function: {
            name: 'browser',
            parameters: {
              type: 'object',
              properties: {
                target: { type: ['string', 'null'] },
                items: { type: 'array', items: { type: 'integer' } },
              },
            },
          },
        },
      ],
    });
  });

  it('replays parallel same-name calls with dropped Google IDs and nested screenshot results', () => {
    const result = deepSeekRequest(
      {
        contents: [
          ...prompt.contents,
          {
            role: 'model',
            parts: [
              { thought: true, text: 'Reason' },
              { functionCall: { name: 'browser', args: { tab: 1 } } },
              { functionCall: { name: 'browser', args: { tab: 2 } } },
            ],
          },
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: 'browser',
                  response: { output: 'one' },
                },
              },
              {
                functionResponse: {
                  name: 'browser',
                  response: { output: 'two' },
                  parts: [{ inlineData: { mimeType: 'image/png', data: 'abc' } }],
                },
              },
            ],
          },
        ],
        generationConfig: { thinkingConfig: { includeThoughts: true } },
      },
      false,
    );
    expect(result).toMatchObject({
      thinking: { type: 'enabled' },
      messages: [
        { role: 'user' },
        {
          role: 'assistant',
          reasoning_content: 'Reason',
          tool_calls: [
            { id: 'call_1_1', function: { arguments: '{"tab":1}' } },
            { id: 'call_1_2' },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1_1' },
        { role: 'tool', tool_call_id: 'call_1_2' },
        { role: 'user', content: [{ type: 'image_url' }] },
      ],
    });
  });

  it('can continue old Gemini tool history without DeepSeek-only reasoning fields', () => {
    const request = deepSeekRequest(
      {
        contents: [
          ...prompt.contents,
          {
            role: 'model',
            parts: [
              {
                functionCall: { id: 'old', name: 'tool', args: {} },
                thoughtSignature: 'opaque-google',
              },
            ],
          },
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'old',
                  name: 'tool',
                  response: { output: 'ok' },
                },
              },
            ],
          },
        ],
        generationConfig: { thinkingConfig: { includeThoughts: true } },
      },
      false,
    );
    expect(request.thinking).toEqual({ type: 'disabled' });
    expect(JSON.stringify(request)).not.toContain('opaque-google');
  });

  it('preserves long context without truncation', () => {
    const long = 'context '.repeat(100_000);
    const output = deepSeekRequest({ contents: [{ parts: [{ text: long }] }] }, false);
    expect(JSON.stringify(output)).toContain(long);
  });

  it.each([
    { contents: [] },
    { ...prompt, cachedContent: 'private-google-cache' },
    {
      contents: [{ parts: [{ inlineData: { mimeType: 'audio/wav', data: 'abc' } }] }],
    },
    {
      contents: [{ parts: [{ fileData: { fileUri: 'https://private/file' } }] }],
    },
    {
      contents: [{ parts: [{ functionResponse: { name: 'missing', response: {} } }] }],
    },
    { ...prompt, tools: [{ googleSearch: {} }] },
    { ...prompt, generationConfig: { candidateCount: 2 } },
  ])('rejects unsupported or incomplete input rather than dropping it: %j', (input) => {
    expect(() => deepSeekRequest(input, false)).toThrow();
  });

  it('bounds uploads without Content-Length and rejects malformed JSON', async () => {
    await expect(boundedJson(new Response('{"large":123}').body, 5)).rejects.toThrow('exceeds');
    await expect(boundedJson(new Response('invalid').body)).rejects.toThrow('Invalid JSON');
  });
});

describe('legacy response conversion', () => {
  it('separates reasoning usage without double counting and keeps the legacy identity for replay', () => {
    expect(googleBody(completion, 'gemini-3.1-pro-preview')).toMatchObject({
      modelVersion: 'gemini-3.1-pro-preview',
      candidates: [
        {
          content: {
            parts: [{ text: 'Think', thought: true }, { text: 'Hello' }],
          },
          finishReason: 'STOP',
        },
      ],
      usageMetadata: {
        promptTokenCount: 100,
        candidatesTokenCount: 12,
        thoughtsTokenCount: 8,
        cachedContentTokenCount: 50,
        totalTokenCount: 120,
      },
    });
  });

  it('converts tool calls with exact JSON arguments and IDs', () => {
    const input = {
      choices: [
        {
          message: {
            tool_calls: [
              {
                id: 'call1',
                function: {
                  name: 'browser',
                  arguments: '{"selector":"[data-x=\\"你好\\"]","args":[1,null]}',
                },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    };
    expect(googleBody(input, 'legacy')).toMatchObject({
      candidates: [
        {
          content: {
            parts: [
              {
                functionCall: {
                  id: 'call1',
                  name: 'browser',
                  args: { selector: '[data-x="你好"]', args: [1, null] },
                },
              },
            ],
          },
          finishReason: 'STOP',
        },
      ],
    });
  });

  it('handles byte-split UTF-8, CRLF, fragmented parallel calls, reasoning and terminal usage', async () => {
    const input =
      ': ping\r\n\r\n' +
      event({ choices: [{ index: 0, delta: { reasoning_content: '想' } }] }) +
      event({ choices: [{ index: 0, delta: { content: '你好' } }] }) +
      event({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call1',
                  function: { name: 'tool', arguments: '{"x":' },
                },
                {
                  index: 1,
                  id: 'call2',
                  function: { name: 'tool2', arguments: '{}' },
                },
              ],
            },
          },
        ],
      }) +
      event({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, function: { arguments: '1}' } }],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }) +
      event({ choices: [], usage: completion.usage }) +
      'data: [DONE]\r\n\r\n';
    const output = await translated(input);
    expect(output).toContain('你好');
    expect(output).toContain('"thought":true');
    expect(output).toContain('"args":{"x":1}');
    expect(output).toContain('"id":"call2"');
    expect(output.match(/"finishReason"/g)).toHaveLength(1);
    expect(output).toContain('"candidatesTokenCount":12');
  });

  it.each([
    event({ choices: [{ index: 0, delta: { content: 'partial' } }] }),
    'data: {malformed}\n\n',
    event({ error: { message: 'sensitive provider failure' } }),
    event({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index: 0, function: { name: 't', arguments: 'invalid' } }],
          },
          finish_reason: 'tool_calls',
        },
      ],
    }),
  ])('fails incomplete or invalid streams explicitly', async (input) => {
    await expect(translated(input)).rejects.toThrow();
  });

  it('rejects oversized events and tool arguments', async () => {
    await expect(translated('data: ' + 'x'.repeat(1_048_577), 64_000)).rejects.toThrow(
      'exceeds limit',
    );
  });
});
