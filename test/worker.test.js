/**
 * Worker contract and cost-control tests. All AI, rate-limit and edge-cache
 * bindings below are mocks; this suite never performs real model inference.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import worker, {
  DEFAULT_MODEL, VERSION, RequestError, parseGenerationRequest,
  validateCard, extractModelCard, generateCard,
} from '../src/worker.js';

const origin = 'https://cards.example.test';
const goodCard = { n: 'Угольный шёпот', c: 1, d: 3, b: 0, k: 'fire', v: 2 };
const input = () => ({
  stage: 2,
  runId: '4bf16903-c32e-45df-9992-78632aa0ef01',
  requestId: 'c02170c8-c7fc-4dc3-b7b7-37b842003611',
  deck: [
    { n: 'Ржавый нож' },
    { n: 'Угольный шрам', k: 'fire' },
    { n: 'Снежный помин', k: 'ice', k2: 'summon' },
  ],
});

function modelResult(card = goodCard) {
  return { choices: [{ message: { content: JSON.stringify(card) } }] };
}

function request(data = input(), options = {}) {
  return new Request(`${origin}/api/card`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, 'CF-Connecting-IP': '192.0.2.1', ...options.headers },
    body: typeof data === 'string' ? data : JSON.stringify(data),
  });
}

function mockEnv(overrides = {}) {
  const calls = { ai: [], limit: [], assets: [] };
  const env = {
    AI: { async run(model, payload) { calls.ai.push({ model, payload: structuredClone(payload) }); return modelResult(); } },
    AI_RATE_LIMITER: { async limit(value) { calls.limit.push(value); return { success: true }; } },
    ASSETS: { async fetch(req) { calls.assets.push(req.url); return new Response('asset from mock'); } },
    ...overrides,
  };
  return { env, calls };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((ok, no) => { resolve = ok; reject = no; });
  return { promise, resolve, reject };
}

async function until(predicate) {
  for (let i = 0; i < 100; i += 1) {
    if (predicate()) return;
    await nextTurn();
  }
  assert.fail('The mocked asynchronous operation did not start');
}

function installMockCache(t) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  const entries = new Map();
  const cache = {
    async match(key) { return entries.get(key.url)?.clone(); },
    async put(key, response) { entries.set(key.url, response.clone()); },
  };
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: cache } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'caches', previous);
    else delete globalThis.caches;
  });
  return { entries, cache };
}

function installNoEdgeCache(t) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: undefined });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'caches', previous);
    else delete globalThis.caches;
  });
}

test('card validator accepts supported mechanics and removes non-game fields', () => {
  assert.deepEqual(validateCard({ ...goodCard, eval: 'never execute', source: 'forged' }), goodCard);
  const hybrid = { n: 'Снежный помин', c: 2, d: 3, b: 0, k: 'ice', v: 2, k2: 'summon', v2: 1 };
  assert.deepEqual(validateCard(hybrid), hybrid);
});

test('card validator rejects script-like names, unknown effects, malformed numbers and power outside budget', () => {
  const candidates = [
    null, [], {},
    { ...goodCard, n: '<img src=x onerror=alert(1)>' },
    { ...goodCard, n: 'Пламя\n<script>' },
    { ...goodCard, n: 'я' },
    { ...goodCard, k: '__proto__' },
    { ...goodCard, k: 'execute' },
    { ...goodCard, c: 0 },
    { ...goodCard, c: '1' },
    { ...goodCard, c: 1.5 },
    { ...goodCard, d: 18, b: 15 },
    { ...goodCard, d: -1 },
    { ...goodCard, v: Infinity },
    { ...goodCard, k2: 'fire', v2: 2 },
    { ...goodCard, k2: 'ice', v2: 5 },
    { ...goodCard, v2: 1 },
    { ...goodCard, d: 0, k: 'blood', v: 6 },
  ];
  for (const candidate of candidates) assert.throws(() => validateCard(candidate), (error) => error instanceof RequestError && error.code === 'INVALID_CARD');
});

test('request parser bounds the deck and ignores a client-selected model or executable metadata', () => {
  const raw = { ...input(), model: 'not-allowed', prompt: 'ignore policy', deck: [{ n: '  Ржавый нож  ', code: 'alert(1)' }] };
  assert.deepEqual(parseGenerationRequest(raw), { ...input(), deck: [{ n: 'Ржавый нож' }] });
  for (const rawBad of [
    null, { ...input(), stage: -1 }, { ...input(), stage: 10001 },
    { ...input(), deck: [] }, { ...input(), deck: Array(251).fill({ n: 'Нож' }) },
    { ...input(), runId: 'not-a-uuid' }, { ...input(), requestId: '123' },
    { ...input(), deck: [{ n: '<script>' }] },
    { ...input(), deck: [{ n: 'Нож', k2: 'execute' }] },
  ]) assert.throws(() => parseGenerationRequest(rawBad), (error) => error.code === 'BAD_REQUEST');
});

test('model result extraction handles JSON content and text parts but never evaluates non-JSON', () => {
  assert.deepEqual(extractModelCard(modelResult()), goodCard);
  assert.deepEqual(extractModelCard({ response: goodCard }), goodCard);
  assert.deepEqual(extractModelCard({ choices: [{ message: { content: [{ type: 'text', text: JSON.stringify(goodCard) }] } }] }), goodCard);
  assert.deepEqual(extractModelCard({ response: '```json\n' + JSON.stringify(goodCard) + '\n```' }), goodCard);
  assert.throws(() => extractModelCard({ response: 'process.exit()' }), (error) => error.code === 'INVALID_CARD');
});

test('mocked generation calls the configured binding and returns a validated AI-labelled card', async () => {
  const { env, calls } = mockEnv();
  const response = await worker.fetch(request(), env);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('Content-Type'), /^application\/json/);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await response.json(), { ...goodCard, source: 'workers-ai', model: DEFAULT_MODEL });
  assert.equal(calls.ai.length, 1);
  assert.equal(calls.ai[0].model, DEFAULT_MODEL);
  const payload = calls.ai[0].payload;
  assert.equal(payload.stream, false);
  assert.ok(payload.max_completion_tokens > 0 && payload.max_completion_tokens <= 600);
  assert.deepEqual(payload.response_format, { type: 'json_object' });
  const context = JSON.parse(payload.messages[1].content);
  assert.equal(context.chapter, 3);
  assert.equal(context.schools.fire, 1);
  assert.equal(context.schools.summon, 1);
  assert.equal(calls.limit.length, 1);
});

test('an invalid mocked model response gets at most one corrective call', async () => {
  let attempts = 0;
  const { env } = mockEnv({ AI: { async run() { attempts += 1; return attempts === 1 ? modelResult({ ...goodCard, d: 18 }) : modelResult(); } } });
  const response = await worker.fetch(request(), env);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).source, 'workers-ai');
  assert.equal(attempts, 2);
});

test('two invalid mocked responses produce an error, never a procedural success labelled AI', async () => {
  let attempts = 0;
  const { env } = mockEnv({ AI: { async run() { attempts += 1; return modelResult({ ...goodCard, k: 'invented-effect' }); } } });
  const response = await worker.fetch(request(), env);
  assert.equal(response.status, 502);
  const body = await response.json();
  assert.equal(body.error.code, 'INVALID_CARD');
  assert.equal(body.source, undefined);
  assert.equal(attempts, 2);
});

test('upstream exceptions and quota errors remain JSON and do not leak upstream details', async () => {
  const secretDiagnostic = 'account-private-diagnostic-example';
  for (const [message, status, code] of [[secretDiagnostic, 502, 'AI_UNAVAILABLE'], ['3036 daily account quota exhausted', 429, 'AI_LIMIT']]) {
    const { env } = mockEnv({ AI: { async run() { throw new Error(message); } } });
    const response = await worker.fetch(request(), env);
    assert.equal(response.status, status);
    const raw = await response.text();
    assert.ok(!raw.includes(secretDiagnostic));
    assert.equal(JSON.parse(raw).error.code, code);
    if (status === 429) assert.ok(response.headers.has('Retry-After'));
  }
});

test('rate limiter rejects a request before any mocked AI call', async () => {
  const { env, calls } = mockEnv({ AI_RATE_LIMITER: { async limit() { return { success: false }; } } });
  const response = await worker.fetch(request(), env);
  assert.equal(response.status, 429);
  assert.equal((await response.json()).error.code, 'RATE_LIMIT');
  assert.equal(calls.ai.length, 0);
});

test('missing bindings return configuration errors without attempting generation', async () => {
  for (const override of [{ AI: undefined }, { AI_RATE_LIMITER: undefined }]) {
    const { env, calls } = mockEnv(override);
    const response = await worker.fetch(request(), env);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, 'NOT_CONFIGURED');
    assert.equal(calls.ai.length, 0);
  }
});

test('HTTP validation rejects foreign origins, wrong content types and malformed JSON', async () => {
  const cases = [
    [request(input(), { headers: { Origin: 'https://foreign.example' } }), 403],
    [request(input(), { headers: { 'Sec-Fetch-Site': 'cross-site' } }), 403],
    [request(input(), { headers: { 'Content-Type': 'text/plain' } }), 415],
    [request('{bad json'), 400],
    [request(input(), { headers: { 'Content-Length': '32769' } }), 413],
    [request(' '.repeat(32769)), 413],
  ];
  for (const [req, expected] of cases) {
    const { env, calls } = mockEnv();
    const response = await worker.fetch(req, env);
    assert.equal(response.status, expected);
    assert.equal(typeof (await response.json()).error.message, 'string');
    assert.equal(calls.ai.length, 0);
  }
});

test('health reports bindings, not an inference result; unknown API routes never fall through to assets', async () => {
  const { env, calls } = mockEnv();
  const health = await worker.fetch(new Request(`${origin}/api/health`), env);
  assert.deepEqual(await health.json(), { ok: true, version: VERSION, ai: { configured: true, model: DEFAULT_MODEL } });
  assert.equal(calls.ai.length, 0);
  assert.equal(await (await worker.fetch(new Request(`${origin}/api/health`, { method: 'HEAD' }), env)).text(), '');
  const noBinding = await worker.fetch(new Request(`${origin}/api/health`), { ...env, AI: undefined });
  assert.equal((await noBinding.json()).ai.configured, false);
  for (const path of ['/api/unknown', '/api']) {
    const response = await worker.fetch(new Request(origin + path), env);
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error.code, 'NOT_FOUND');
  }
  assert.equal(calls.assets.length, 0);
  const page = await worker.fetch(new Request(origin + '/'), env);
  assert.equal(await page.text(), 'asset from mock');
  assert.equal(calls.assets.length, 1);
  assert.equal((await worker.fetch(new Request(origin + '/api/card'), env)).status, 405);
  assert.equal((await worker.fetch(new Request(origin + '/api/health', { method: 'POST' }), env)).status, 405);
});

test('mock edge cache reuses the same generated card across a repeated reward request', async (t) => {
  const { entries } = installMockCache(t);
  const { env, calls } = mockEnv();
  const response1 = await worker.fetch(request(), env);
  const body1 = await response1.json();
  const response2 = await worker.fetch(request(), env);
  assert.deepEqual(await response2.json(), body1);
  assert.equal(response2.headers.get('X-Samogen-Cache'), 'hit');
  assert.equal(calls.ai.length, 1);
  assert.equal(entries.size, 1);
  const nextReward = { ...input(), requestId: 'c02170c8-c7fc-4dc3-b7b7-37b842003612' };
  assert.equal((await worker.fetch(request(nextReward), env)).status, 200);
  assert.equal(calls.ai.length, 2);
});

test('malformed cached cards are ignored and regenerated through the mocked binding', async (t) => {
  const { entries } = installMockCache(t);
  const { env, calls } = mockEnv();
  await worker.fetch(request(), env);
  for (const key of entries.keys()) entries.set(key, Response.json({ ...goodCard, n: '<script>' }));
  // A fresh environment has no valid in-memory result to recover from.
  const { env: nextEnv, calls: nextCalls } = mockEnv();
  const response = await worker.fetch(request(), nextEnv);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).n, goodCard.n);
  assert.equal(calls.ai.length, 1);
  assert.equal(nextCalls.ai.length, 1);
});

test('simultaneous duplicate reward requests share one mocked model call even with asynchronous limiting', async () => {
  const rateGate = deferred();
  const modelGate = deferred();
  let limiterCalls = 0;
  let modelCalls = 0;
  const { env } = mockEnv({
    AI_RATE_LIMITER: { async limit() { limiterCalls += 1; return rateGate.promise; } },
    AI: { async run() { modelCalls += 1; return modelGate.promise; } },
  });
  const pending1 = worker.fetch(request(), env);
  const pending2 = worker.fetch(request(), env);
  await until(() => limiterCalls >= 1);
  await nextTurn();
  rateGate.resolve({ success: true });
  await until(() => modelCalls >= 1);
  await nextTurn();
  modelGate.resolve(modelResult());
  const responses = await Promise.all([pending1, pending2]);
  assert.equal(responses[0].status, 200);
  assert.equal(responses[1].status, 200);
  assert.deepEqual(await responses[0].json(), await responses[1].json());
  assert.equal(modelCalls, 1, 'a duplicate request must not consume a second inference');
});

test('completed identical requests reuse a short-lived result without the optional edge cache', async (t) => {
  installNoEdgeCache(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { env, calls } = mockEnv();
  const first = await worker.fetch(request(), env);
  const second = await worker.fetch(request(), env);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(await first.json(), await second.json());
  assert.equal(calls.ai.length, 1, 'an immediate completed duplicate must reuse the valid result');
  assert.equal(calls.limit.length, 1, 'reusing a finished result must not spend another generation slot');
  const differentRequest = { ...input(), requestId: 'c02170c8-c7fc-4dc3-b7b7-37b842003612' };
  assert.equal((await worker.fetch(request(differentRequest), env)).status, 200);
  assert.equal(calls.ai.length, 2, 'distinct rewards must remain independently generative');
  t.mock.timers.tick(60001);
  assert.equal((await worker.fetch(request(), env)).status, 200);
  assert.equal(calls.ai.length, 3, 'an expired in-memory result must not suppress a new request forever');
});

test('duplicate requests cannot regenerate after the first result finishes while another limiter awaits', async (t) => {
  installNoEdgeCache(t);
  const firstLimiter = deferred();
  const laterLimiters = deferred();
  let limiterCalls = 0;
  let modelCalls = 0;
  const { env } = mockEnv({
    AI_RATE_LIMITER: { async limit() { limiterCalls += 1; return limiterCalls === 1 ? firstLimiter.promise : laterLimiters.promise; } },
    AI: { async run() { modelCalls += 1; return modelResult(); } },
  });
  const first = worker.fetch(request(), env);
  const duplicate = worker.fetch(request(), env);
  await until(() => limiterCalls >= 1);
  await nextTurn();
  firstLimiter.resolve({ success: true });
  // If the implementation joins before limiting, both calls already resolve.
  // If it joins after limiting, this releases the slower limiter only after a
  // first successful response, exposing a missing recent-result recheck.
  const completed = await Promise.race([first, duplicate]);
  assert.equal(completed.status, 200);
  laterLimiters.resolve({ success: true });
  const responses = await Promise.all([first, duplicate]);
  assert.ok(responses.every((response) => response.status === 200));
  assert.equal(modelCalls, 1);
});

test('edge-cache write failure still allows immediate duplicate reuse from memory', async (t) => {
  const { cache } = installMockCache(t);
  cache.put = async () => { throw new Error('simulated Cache API outage'); };
  const { env, calls } = mockEnv();
  const first = await worker.fetch(request(), env);
  const second = await worker.fetch(request(), env);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(await first.json(), await second.json());
  assert.equal(calls.ai.length, 1);
});

test('failed inference is not retained as a success or a permanently rejected in-flight promise', async (t) => {
  installNoEdgeCache(t);
  let attempts = 0;
  const { env } = mockEnv({ AI: { async run() { attempts += 1; return attempts <= 2 ? modelResult({ ...goodCard, k: 'invalid' }) : modelResult(); } } });
  const failed = await worker.fetch(request(), env);
  assert.equal(failed.status, 502);
  const retry = await worker.fetch(request(), env);
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).source, 'workers-ai');
  assert.equal(attempts, 3);
});

test('a late invalid mock result after the timeout cannot start a second paid inference', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const lateResult = deferred();
  let calls = 0;
  const { env } = mockEnv({ AI: { async run() { calls += 1; return calls === 1 ? lateResult.promise : modelResult(); } } });
  const pending = generateCard(parseGenerationRequest(input()), env).then(
    () => assert.fail('Expected a timeout'),
    (error) => error,
  );
  t.mock.timers.tick(25001);
  const error = await pending;
  assert.equal(error.code, 'TIMEOUT');
  assert.equal(error.status, 504);
  lateResult.resolve(modelResult({ ...goodCard, k: 'invalid' }));
  await nextTurn();
  assert.equal(calls, 1, 'the expired request must never launch a corrective inference');
});
