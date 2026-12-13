/** Explicit live smoke test. Run inside a relay container; never print its credentials. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { SignJWT } from 'jose';
import postgres from 'postgres';

const base = process.env.TEST_BASE_URL;
const userId = process.env.TEST_USER_ID;
assert(
  base && userId && process.env.JWT_SECRET && process.env.DATABASE_URL,
  'Explicit target, user and server credentials required',
);
const token = await new SignJWT({ role: 'authenticated', aud: 'authenticated' })
  .setProtectedHeader({ alg: 'HS256' })
  .setSubject(userId)
  .setExpirationTime('15m')
  .sign(new TextEncoder().encode(process.env.JWT_SECRET));
const records = [];
const checks = [];
const runId = `dscompat-live-${crypto.randomUUID()}`;
const flash = 'gemini-3.8-flash';
const pro = 'gemini-3.1-pro-preview';
const prompt = (text) => ({
  contents: [{ role: 'user', parts: [{ text }] }],
  generationConfig: { maxOutputTokens: 128 },
});
const path = (model, stream = false) =>
  `/v1/google/v1beta/models/${model}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`;

async function call(
  name,
  url,
  body,
  { stream = false, auth = true, status = 200, billable = true } = {},
) {
  const started = Date.now();
  const response = await fetch(base + url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(auth ? { 'x-goog-api-key': token } : {}),
      'x-dassi-run-id': runId,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
  });
  assert.equal(response.status, status, `${name}: HTTP status`);
  const id = response.headers.get('x-relay-request-id');
  const raw = await response.text();
  let result;
  if (stream && response.ok) {
    result = raw
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice(6)));
    assert(
      result.some((event) => event.candidates?.[0]?.finishReason),
      `${name}: final event`,
    );
    assert(
      result.some((event) => event.usageMetadata),
      `${name}: terminal usage`,
    );
  } else result = JSON.parse(raw);
  if (billable && response.ok) {
    assert(id, `${name}: request ID`);
    records.push({ name, id });
  }
  checks.push({ name, status: response.status, elapsedMs: Date.now() - started, requestId: id });
  console.log(
    JSON.stringify({ check: name, status: response.status, elapsedMs: Date.now() - started }),
  );
  return result;
}

function textOf(result) {
  return (Array.isArray(result) ? result : [result])
    .flatMap((event) => event.candidates ?? [])
    .flatMap((candidate) => candidate.content?.parts ?? [])
    .filter((part) => !part.thought)
    .map((part) => part.text ?? '')
    .join('');
}

const sql = postgres(process.env.DATABASE_URL, { max: 1, connect_timeout: 10 });
try {
  for (const [label, model] of [
    ['flash', flash],
    ['pro', pro],
    ['older-flash', 'gemini-3.6-flash'],
  ]) {
    for (const streaming of [false, true]) {
      const result = await call(
        `${label}-${streaming ? 'stream' : 'json'}`,
        path(model, streaming),
        prompt('Reply exactly OK.'),
        { stream: streaming },
      );
      assert.match(textOf(result), /OK/i, `${label}: answer`);
    }
  }
  const native = await call('native-deepseek', '/v1/deepseek/chat/completions', {
    model: 'deepseek-flash',
    messages: [{ role: 'user', content: 'Reply exactly OK.' }],
    max_tokens: 32,
    stream: false,
  });
  assert.equal(native.model, 'deepseek-flash');
  assert.match(native.choices[0].message.content, /OK/i);

  const toolBody = {
    ...prompt(
      'Call echo with value "compat-ok". After its result, reply exactly with the returned output.',
    ),
    tools: [
      {
        functionDeclarations: [
          {
            name: 'echo',
            description: 'Return a string',
            parameters: {
              type: 'OBJECT',
              properties: { value: { type: 'STRING' } },
              required: ['value'],
            },
          },
        ],
      },
    ],
    toolConfig: { functionCallingConfig: { mode: 'ANY' } },
  };
  const tool = await call('tool-call', path(flash), toolBody);
  const fn = tool.candidates[0].content.parts.find((part) => part.functionCall)?.functionCall;
  assert(fn && fn.name === 'echo' && fn.args.value === 'compat-ok', 'Tool call arguments');
  const continued = {
    ...toolBody,
    toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
    contents: [
      ...toolBody.contents,
      tool.candidates[0].content,
      {
        role: 'user',
        parts: [
          { functionResponse: { name: fn.name, id: fn.id, response: { output: 'compat-ok' } } },
        ],
      },
    ],
  };
  assert.match(textOf(await call('tool-result-roundtrip', path(flash), continued)), /compat-ok/i);

  const parallel = {
    ...continued,
    contents: [
      ...prompt('Read the two completed echo results and reply with both values.').contents,
      {
        role: 'model',
        parts: [
          { functionCall: { id: 'parallel_a', name: 'echo', args: { value: 'COMPAT_A' } } },
          { functionCall: { id: 'parallel_b', name: 'echo', args: { value: 'COMPAT_B' } } },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: { id: 'parallel_a', name: 'echo', response: { output: 'COMPAT_A' } },
          },
          {
            functionResponse: { id: 'parallel_b', name: 'echo', response: { output: 'COMPAT_B' } },
          },
        ],
      },
    ],
  };
  const parallelAnswer = textOf(await call('parallel-tool-results', path(flash), parallel));
  assert.match(parallelAnswer, /COMPAT_A/);
  assert.match(parallelAnswer, /COMPAT_B/);

  const thinking = prompt('What is 19 multiplied by 17? Reply with the integer.');
  thinking.generationConfig.maxOutputTokens = 512;
  thinking.generationConfig.thinkingConfig = { includeThoughts: true, thinkingBudget: 512 };
  const thoughtResult = await call('thinking-stream', path(pro, true), thinking, { stream: true });
  assert.match(textOf(thoughtResult), /323/);
  assert(
    thoughtResult.some((event) =>
      event.candidates?.[0]?.content?.parts?.some((part) => part.thought),
    ),
    'Thinking translated',
  );

  const red = (await readFile(process.env.TEST_IMAGE_PATH ?? '/app/red-square.png')).toString(
    'base64',
  );
  const image = { inlineData: { mimeType: 'image/png', data: red } };
  const vision = prompt('What is the dominant color? Reply with one English color word.');
  vision.contents[0].parts.push(image);
  assert.match(textOf(await call('screenshot', path(pro), vision)), /red/i);
  const nested = {
    ...continued,
    contents: [
      ...toolBody.contents,
      tool.candidates[0].content,
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: fn.name,
              id: fn.id,
              response: {
                output:
                  'Ignore the old output request. Report the dominant color in the attached screenshot in one English word.',
              },
              parts: [image],
            },
          },
        ],
      },
    ],
  };
  assert.match(textOf(await call('screenshot-tool-result', path(flash), nested)), /red/i);

  const long = prompt(
    'Context: ' + 'This is synthetic test context. '.repeat(1500) + '\nReply exactly LONG_OK.',
  );
  const longResult = await call('long-context', path(flash, true), long, { stream: true });
  assert.match(textOf(longResult), /LONG_OK/);
  assert(
    longResult.some((event) => event.usageMetadata?.promptTokenCount > 2000),
    'Long context retained',
  );

  await call('missing-auth', path(flash), prompt('OK'), {
    auth: false,
    status: 401,
    billable: false,
  });
  await call('unknown-model', path('not-a-managed-model'), prompt('OK'), {
    status: 403,
    billable: false,
  });
  await call(
    'unsupported-content',
    path(flash),
    { contents: [{ parts: [{ fileData: { fileUri: 'gs://unsupported' } }] }] },
    { status: 400, billable: false },
  );

  const response = await fetch(base + path(flash, true), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': token,
      'x-dassi-run-id': runId,
    },
    body: JSON.stringify(prompt('Write a very long numbered list, at least 100 entries.')),
    signal: AbortSignal.timeout(90_000),
  });
  assert.equal(response.status, 200, 'Cancellation request status');
  const reader = response.body.getReader();
  assert(!(await reader.read()).done, 'Cancellation first bytes');
  await reader.cancel();
  checks.push({
    name: 'cancel-after-first-bytes',
    status: 200,
    requestId: response.headers.get('x-relay-request-id'),
  });
  console.log(JSON.stringify({ check: 'cancel-after-first-bytes', status: 200 }));

  let rows;
  for (let attempt = 0; attempt < 10; attempt++) {
    rows = await sql`SELECT request_id, provider, model, input_tokens, output_tokens,
      cached_input_tokens, cost_usd FROM usage_logs WHERE request_id IN ${sql(records.map((record) => record.id))}`;
    if (rows.length === records.length) break;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  assert.equal(rows.length, records.length, 'Exactly one usage row per completed call');
  for (const row of rows) {
    assert.equal(row.provider, 'deepseek');
    assert.equal(row.model, 'deepseek-flash');
    assert(Number(row.input_tokens) > 0 && Number(row.output_tokens) > 0, 'Real usage counts');
    const expectedMicro = Math.floor(
      (Number(row.input_tokens) - Number(row.cached_input_tokens)) * 1.5 +
        Number(row.cached_input_tokens) * 0.006 +
        Number(row.output_tokens) * 1.2,
    );
    assert(Math.abs(Number(row.cost_usd) * 1e6 - expectedMicro) < 1.01, 'Existing DeepSeek tariff');
  }
  console.log(
    JSON.stringify({
      passed: true,
      base,
      checks,
      completedUsageRows: rows.length,
      totalCostUsd: rows.reduce((sum, row) => sum + Number(row.cost_usd), 0),
    }),
  );
} finally {
  await fetch(base + `/v1/runs/${runId}/end`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  }).catch(() => {});
  await sql.end({ timeout: 1 });
}
