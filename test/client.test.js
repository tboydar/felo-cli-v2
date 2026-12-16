import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient, FeloError } from '../src/client.js';
import { fakeFetch, ok, apiError, jsonResponse } from './helpers.js';

test('拒絕非 /v2/ 路徑，而且完全不發出請求（保護平台餘額）', async () => {
  const fetch = fakeFetch();
  const client = createClient({ apiKey: 'k', fetchImpl: fetch });
  for (const p of ['/api/v1/data/chat', '/v1/beta/tavily/search', '/api/v1/chat/completions', 'v2/chat', '/v2/../api/v1/x']) {
    await assert.rejects(client.request('POST', p, { body: {} }), (e) => e instanceof FeloError && e.code === 'PATH_NOT_ALLOWED');
  }
  assert.equal(fetch.calls.length, 0);
});

test('送出 Bearer 金鑰與 JSON body 到 openapi.felo.ai', async () => {
  const fetch = fakeFetch({ 'POST /v2/chat': ok({ answer: 'hi' }) });
  const client = createClient({ apiKey: 'secret-key', fetchImpl: fetch });
  await client.request('POST', '/v2/chat', { body: { query: 'q' } });
  const c = fetch.calls[0];
  assert.equal(c.url.origin, 'https://openapi.felo.ai');
  assert.equal(c.headers.Authorization, 'Bearer secret-key');
  assert.equal(c.headers['Content-Type'], 'application/json');
  assert.deepEqual(c.body, { query: 'q' });
});

test('status 200 + code OK 時回傳 data', async () => {
  const client = createClient({ apiKey: 'k', fetchImpl: fakeFetch({ 'POST /v2/chat': ok({ answer: 'A' }) }) });
  assert.deepEqual(await client.request('POST', '/v2/chat', { body: {} }), { answer: 'A' });
});

test('也接受舊格式 status "ok"', async () => {
  const fetch = fakeFetch({ 'GET /v2/youtube/subtitling': jsonResponse(200, { status: 'ok', message: null, data: { title: 'T' } }) });
  const client = createClient({ apiKey: 'k', fetchImpl: fetch });
  assert.deepEqual(await client.request('GET', '/v2/youtube/subtitling'), { title: 'T' });
});

test('GET 的 query 參數會編碼，undefined 的參數不送', async () => {
  const fetch = fakeFetch({ 'GET /v2/youtube/subtitling': ok({}) });
  const client = createClient({ apiKey: 'k', fetchImpl: fetch });
  await client.request('GET', '/v2/youtube/subtitling', { query: { video_code: 'a b', language: undefined, with_time: true } });
  const sp = fetch.calls[0].url.searchParams;
  assert.equal(sp.get('video_code'), 'a b');
  assert.equal(sp.has('language'), false);
  assert.equal(sp.get('with_time'), 'true');
});

test('402 轉成 FeloError，提示是 Pro 點數不足、不是平台餘額', async () => {
  const fetch = fakeFetch({ 'POST /v2/ppts': apiError(402, 'INSUFFICIENT_CREDITS', 'Insufficient credits available') });
  const client = createClient({ apiKey: 'k', fetchImpl: fetch });
  await assert.rejects(client.request('POST', '/v2/ppts', { body: {} }), (e) => {
    assert.ok(e instanceof FeloError);
    assert.equal(e.status, 402);
    assert.equal(e.code, 'INSUFFICIENT_CREDITS');
    assert.equal(e.requestId, 'req_err');
    assert.match(e.hint, /Pro 點數/);
    assert.match(e.hint, /不是平台餘額/);
    return true;
  });
});

test('429 重試用完後，錯誤會帶出 Retry-After 秒數', async () => {
  const fetch = fakeFetch({ 'POST /v2/chat': apiError(429, 'RATE_LIMITED', 'Too many requests', { 'Retry-After': '17' }) });
  const slept = [];
  const client = createClient({ apiKey: 'k', fetchImpl: fetch, sleep: async (ms) => { slept.push(ms); } });
  await assert.rejects(client.request('POST', '/v2/chat', { body: {} }), (e) => e.status === 429 && e.retryAfter === 17 && /17/.test(e.hint));
  assert.deepEqual(slept, [17000, 17000, 17000]);
  assert.equal(fetch.calls.length, 4);
});

test('HTTP 200 但 body 是錯誤狀態時也要丟錯', async () => {
  const fetch = fakeFetch({ 'POST /v2/chat': jsonResponse(200, { status: 502, code: 'CHAT_FAILED', message: 'boom', request_id: 'r1' }) });
  const client = createClient({ apiKey: 'k', fetchImpl: fetch });
  await assert.rejects(client.request('POST', '/v2/chat', { body: {} }), (e) => e.code === 'CHAT_FAILED' && e.requestId === 'r1');
});

test('回應不是 JSON 時丟出 INVALID_RESPONSE', async () => {
  const fetch = fakeFetch({ 'POST /v2/chat': new Response('<html>oops</html>', { status: 502 }) });
  const client = createClient({ apiKey: 'k', fetchImpl: fetch });
  await assert.rejects(client.request('POST', '/v2/chat', { body: {} }), (e) => e.code === 'INVALID_RESPONSE' && e.status === 502);
});

test('429 會依 Retry-After 等待後自動重試，並提示使用者', async () => {
  let n = 0;
  const fetch = fakeFetch({ 'POST /v2/chat': () => (++n === 1 ? apiError(429, 'RATE_LIMITED', 'slow down', { 'Retry-After': '2' }) : ok({ answer: 'A' })) });
  const slept = [];
  const notices = [];
  const client = createClient({ apiKey: 'k', fetchImpl: fetch, sleep: async (ms) => { slept.push(ms); }, onNotice: (m) => notices.push(m) });
  assert.deepEqual(await client.request('POST', '/v2/chat', { body: {} }), { answer: 'A' });
  assert.equal(n, 2);
  assert.deepEqual(slept, [2000]);
  assert.match(notices[0], /2 秒後自動重試/);
});

test('429 沒有 Retry-After 時預設等 5 秒', async () => {
  let n = 0;
  const fetch = fakeFetch({ 'POST /v2/chat': () => (++n === 1 ? apiError(429, 'RATE_LIMITED', 'x') : ok({})) });
  const slept = [];
  const client = createClient({ apiKey: 'k', fetchImpl: fetch, sleep: async (ms) => { slept.push(ms); } });
  await client.request('POST', '/v2/chat', { body: {} });
  assert.deepEqual(slept, [5000]);
});

test('429 連續超過 3 次重試就放棄', async () => {
  const fetch = fakeFetch({ 'POST /v2/chat': apiError(429, 'RATE_LIMITED', 'x', { 'Retry-After': '1' }) });
  const client = createClient({ apiKey: 'k', fetchImpl: fetch, sleep: async () => {} });
  await assert.rejects(client.request('POST', '/v2/chat', { body: {} }), (e) => e.status === 429);
  assert.equal(fetch.calls.length, 4);
});

test('其他錯誤（例如 503）不自動重試，避免重複扣點', async () => {
  const fetch = fakeFetch({ 'POST /v2/ppts': apiError(503, 'SERVICE_UNAVAILABLE', 'x') });
  const client = createClient({ apiKey: 'k', fetchImpl: fetch, sleep: async () => {} });
  await assert.rejects(client.request('POST', '/v2/ppts', { body: {} }), (e) => e.status === 503);
  assert.equal(fetch.calls.length, 1);
});

test('每次請求都先排隊取得位置，出錯也一定釋放', async () => {
  const events = [];
  const limiter = { acquire: async () => { events.push('acquire'); return { release: async () => { events.push('release'); } }; } };
  const fetch = fakeFetch({ 'POST /v2/chat': apiError(500, 'CHAT_FAILED', 'x') });
  const client = createClient({ apiKey: 'k', fetchImpl: fetch, limiter });
  await assert.rejects(client.request('POST', '/v2/chat', { body: {} }));
  assert.deepEqual(events, ['acquire', 'release']);
});

test('重試時會先釋放位置再等待，讓其他行程可以先用', async () => {
  const events = [];
  let n = 0;
  const limiter = { acquire: async () => { events.push('acquire'); return { release: async () => { events.push('release'); } }; } };
  const fetch = fakeFetch({ 'POST /v2/chat': () => (++n === 1 ? apiError(429, 'RATE_LIMITED', 'x', { 'Retry-After': '1' }) : ok({})) });
  const client = createClient({ apiKey: 'k', fetchImpl: fetch, limiter, sleep: async () => { events.push('sleep'); } });
  await client.request('POST', '/v2/chat', { body: {} });
  assert.deepEqual(events, ['acquire', 'release', 'sleep', 'acquire', 'release']);
});

test('非 /v2 路徑在排隊之前就被擋下', async () => {
  let acquired = 0;
  const limiter = { acquire: async () => { acquired++; return { release: async () => {} }; } };
  const client = createClient({ apiKey: 'k', fetchImpl: fakeFetch(), limiter });
  await assert.rejects(client.request('POST', '/api/v1/x', { body: {} }));
  assert.equal(acquired, 0);
});
