// 依 codex 與 cc-zai 的 code review 補上的測試
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createClient } from '../src/client.js';
import { createLimiter } from '../src/queue.js';
import { parseDotenvValue } from '../src/config.js';
import { run, fakeFetch, ok, apiError, jsonResponse } from './helpers.js';

// ===== 白名單與連線 =====

test('URL 正規化的繞過手法都會被擋下（%2e、反斜線、%5c、query、fragment）', async () => {
  const fetch = fakeFetch();
  const client = createClient({ apiKey: 'k', fetchImpl: fetch });
  for (const p of ['/v2/%2e%2e/api/v1/x', '/v2/..\\api/v1/x', '/v2/%2E%2E/x', '/v2/.%2e/x', '/v2/%5c..%5capi', '/v2/chat?x=/api/v1', '/v2/chat#frag']) {
    await assert.rejects(client.request('POST', p, { body: {} }), (e) => e.code === 'PATH_NOT_ALLOWED', p);
  }
  assert.equal(fetch.calls.length, 0);
});

test('不跟隨 HTTP 重新導向（redirect: error）', async () => {
  const fetch = fakeFetch({ 'POST /v2/chat': ok({ answer: 'a' }) });
  await createClient({ apiKey: 'k', fetchImpl: fetch }).request('POST', '/v2/chat', { body: {} });
  assert.equal(fetch.calls[0].init.redirect, 'error');
});

test('createClient 不接受自訂 baseUrl，一律送到 openapi.felo.ai', async () => {
  const fetch = fakeFetch({ 'POST /v2/chat': ok({}) });
  await createClient({ apiKey: 'k', fetchImpl: fetch, baseUrl: 'https://evil.example/api/v1' }).request('POST', '/v2/chat', { body: {} });
  assert.equal(fetch.calls[0].url.origin, 'https://openapi.felo.ai');
  assert.equal(fetch.calls[0].path, '/v2/chat');
});

test('請求逾時轉成 TIMEOUT 錯誤，不重試，並提醒可能已受理', async () => {
  const fetch = fakeFetch({
    'POST /v2/ppts': (call) => new Promise((_, reject) => {
      // AbortSignal.timeout 的計時器是 unref 的；測試內的假 fetch 沒有 socket，需自行保持事件迴圈存活
      const keepAlive = setInterval(() => {}, 1000);
      call.init.signal.addEventListener('abort', () => {
        clearInterval(keepAlive);
        reject(call.init.signal.reason);
      }, { once: true });
    }),
  });
  const client = createClient({ apiKey: 'k', fetchImpl: fetch, timeoutMs: 30, sleep: async () => {} });
  await assert.rejects(client.request('POST', '/v2/ppts', { body: {} }), (e) => e.code === 'TIMEOUT' && /可能已/.test(e.hint));
  assert.equal(fetch.calls.length, 1);
});

test('成功回應但缺少 data 時視為 INVALID_RESPONSE', async () => {
  const client = createClient({ apiKey: 'k', fetchImpl: fakeFetch({ 'POST /v2/chat': jsonResponse(200, { status: 200, code: 'OK' }) }) });
  await assert.rejects(client.request('POST', '/v2/chat', { body: {} }), (e) => e.code === 'INVALID_RESPONSE');
});

// ===== 重試 =====

test('只有真正的 HTTP 429 才重試（body 寫 429 但 HTTP 不是 429 不重試）', async () => {
  for (const [http, bodyStatus] of [[503, 429], [200, 429]]) {
    const fetch = fakeFetch({ 'POST /v2/ppts': jsonResponse(http, { status: bodyStatus, code: 'RATE_LIMITED', message: 'x', request_id: 'r' }) });
    const client = createClient({ apiKey: 'k', fetchImpl: fetch, sleep: async () => {} });
    await assert.rejects(client.request('POST', '/v2/ppts', { body: {} }));
    assert.equal(fetch.calls.length, 1, http + '/' + bodyStatus);
  }
});

test('retry429: false 時不自動重試', async () => {
  const fetch = fakeFetch({ 'POST /v2/ppts': apiError(429, 'RATE_LIMITED', 'x', { 'Retry-After': '1' }) });
  const client = createClient({ apiKey: 'k', fetchImpl: fetch, sleep: async () => {} });
  await assert.rejects(client.request('POST', '/v2/ppts', { body: {}, retry429: false }), (e) => e.status === 429);
  assert.equal(fetch.calls.length, 1);
});

test('Retry-After 是 HTTP 日期時，依日期計算等待秒數', async () => {
  let n = 0;
  const nowMs = Date.parse('2026-12-16T04:00:00Z');
  const fetch = fakeFetch({ 'POST /v2/chat': () => (++n === 1 ? apiError(429, 'RATE_LIMITED', 'x', { 'Retry-After': 'Wed, 16 Dec 2026 04:00:30 GMT' }) : ok({})) });
  const slept = [];
  const client = createClient({ apiKey: 'k', fetchImpl: fetch, now: () => nowMs, sleep: async (ms) => { slept.push(ms); } });
  await client.request('POST', '/v2/chat', { body: {} });
  assert.deepEqual(slept, [30000]);
});

test('Retry-After 超過 120 秒就不自動等待，直接回報', async () => {
  const fetch = fakeFetch({ 'POST /v2/chat': apiError(429, 'RATE_LIMITED', 'x', { 'Retry-After': '99999999' }) });
  const slept = [];
  const client = createClient({ apiKey: 'k', fetchImpl: fetch, sleep: async (ms) => { slept.push(ms); } });
  await assert.rejects(client.request('POST', '/v2/chat', { body: {} }), (e) => e.status === 429 && /99999999/.test(e.hint));
  assert.equal(fetch.calls.length, 1);
  assert.deepEqual(slept, []);
});

test('釋放排隊名額失敗不會蓋掉成功的結果', async () => {
  const limiter = { acquire: async () => ({ release: async () => { throw new Error('rm failed'); } }) };
  const notices = [];
  const client = createClient({ apiKey: 'k', fetchImpl: fakeFetch({ 'POST /v2/ppts': ok({ task_id: 'T1' }) }), limiter, onNotice: (m) => notices.push(m) });
  assert.deepEqual(await client.request('POST', '/v2/ppts', { body: {} }), { task_id: 'T1' });
  assert.match(notices.join('\n'), /rm failed/);
});

// ===== 金鑰 =====

test('API 錯誤訊息裡如果出現金鑰，輸出時會遮罩', async () => {
  const key = 'fk-SECRETSECRET-1234';
  const fetch = fakeFetch({ 'POST /v2/chat': apiError(401, 'INVALID_API_KEY', 'key ' + key + ' is invalid') });
  const r = await run(['search', 'q'], { fetch, env: { FELO_API_KEY: key } });
  assert.doesNotMatch(r.stdout + r.stderr, /SECRETSECRET/);
  assert.match(r.stderr, /fk-…1234/);
});

test('選項放在指令前面時（--api-key=金鑰），錯誤訊息不會印出金鑰', async () => {
  const r = await run(['--api-key=fk-TOPSECRETVALUE-9', 'doctor']);
  assert.equal(r.code, 2);
  assert.doesNotMatch(r.stdout + r.stderr, /TOPSECRET/);
  assert.match(r.stderr, /放在指令後面/);
});

test('明確給了空白的 --api-key 時直接報錯，不改用其他金鑰', async () => {
  const fetch = fakeFetch();
  const r = await run(['ppt', 'create', 'q', '--api-key', '', '--yes'], { fetch, env: { FELO_API_KEY: 'fk-other-account-key' } });
  assert.equal(r.code, 2);
  assert.equal(fetch.calls.length, 0);
  assert.match(r.stderr, /--api-key/);
});

test('金鑰含有換行或空白時拒絕送出，也不印出金鑰', async () => {
  const fetch = fakeFetch();
  const r = await run(['search', 'q'], { fetch, env: { FELO_API_KEY: 'fk-abc\ndef-1234567' } });
  assert.equal(r.code, 2);
  assert.equal(fetch.calls.length, 0);
  assert.doesNotMatch(r.stderr, /def-1234567/);
});

test('~/.env 的值少了右引號時，去掉左引號', () => {
  assert.equal(parseDotenvValue('FELO_API_KEY="fk-abc123', 'FELO_API_KEY'), 'fk-abc123');
});

// ===== 同意與參數 =====

test('--yes 後面接 false 之類的值會被拒絕，不會當作同意', async () => {
  for (const argv of [['ppt', 'export', 'B', '--yes', 'false'], ['ppt', 'create', 'q', '--yes', 'false'], ['x', 'search', 'q', '-y', 'no']]) {
    const fetch = fakeFetch({ 'GET /v2/ppts/B/export': ok({ status: 'NOT_STARTED' }) });
    const r = await run(argv, { fetch });
    assert.equal(r.code, 2, argv.join(' '));
    assert.equal(fetch.calls.length, 0, argv.join(' '));
    assert.match(r.stderr, /--yes/);
  }
});

test('只接受一個 ID 的指令，多給參數會報錯', async () => {
  const fetch = fakeFetch();
  for (const argv of [['ppt', 'export', 'B', 'C', '--yes'], ['ppt', 'status', 'T', 'X'], ['youtube', 'a', 'b'], ['fetch', 'https://a', 'https://b']]) {
    const r = await run(argv, { fetch });
    assert.equal(r.code, 2, argv.join(' '));
  }
  assert.equal(fetch.calls.length, 0);
});

test('互動確認時按 Ctrl-C / Ctrl-D（confirm 丟出錯誤）視為取消', async () => {
  const fetch = fakeFetch();
  const r = await run(['x', 'search', 'q'], { fetch, isTTY: true, confirm: async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; } });
  assert.equal(r.code, 1);
  assert.equal(fetch.calls.length, 0);
  assert.match(r.stderr, /未送出扣點請求/);
  assert.doesNotMatch(r.stderr, /\n\s+at /);
});

test('數字參數：超出安全整數或上限時報錯', async () => {
  const fetch = fakeFetch();
  for (const argv of [['x', 'search', 'q', '--yes', '--limit', '9'.repeat(400)], ['ppt', 'themes', '--size', '101']]) {
    const r = await run(argv, { fetch });
    assert.equal(r.code, 2, argv.slice(0, 3).join(' '));
  }
  assert.equal(fetch.calls.length, 0);
});

test('日期參數：不存在的日期（2026-02-30）會報錯', async () => {
  const fetch = fakeFetch();
  const r = await run(['x', 'search', 'q', '--yes', '--since', '2026-02-30'], { fetch });
  assert.equal(r.code, 2);
  assert.equal(fetch.calls.length, 0);
});

test('Object 原型上的名稱（toString 等）視為未知指令，exit 2', async () => {
  for (const name of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
    const r = await run([name]);
    assert.equal(r.code, 2, name);
  }
});

test('X 確認訊息：user-info 依帳號數說明最多扣幾點；user-search、replies 說明沒有筆數上限', async () => {
  const r1 = await run(['x', 'user-info', 'a', 'b', 'c']);
  assert.equal(r1.code, 2);
  assert.match(r1.stderr, /最多扣 3 點/);
  assert.match((await run(['x', 'user-search', 'felo'])).stderr, /沒有筆數上限/);
  assert.match((await run(['x', 'replies', '123'])).stderr, /沒有筆數上限/);
});

// ===== PPT =====

test('ppt export：狀態不明時不送出 POST，exit 1', async () => {
  for (const data of [{}, { status: 'UNKNOWN' }]) {
    const fetch = fakeFetch({ 'GET /v2/ppts/B/export': ok(data) });
    const r = await run(['ppt', 'export', 'B', '--yes'], { fetch });
    assert.equal(r.code, 1);
    assert.equal(fetch.calls.filter((c) => c.method === 'POST').length, 0);
    assert.match(r.stderr, /無法確認/);
  }
});

test('ppt export：上次匯出失敗時，同意後重新送出', async () => {
  let gets = 0;
  const fetch = fakeFetch({
    'GET /v2/ppts/B/export': () => (++gets === 1 ? ok({ status: 'FAILED' }) : ok({ status: 'COMPLETED', download_url: 'https://dl.example/r.pptx' })),
    'POST /v2/ppts/B/export': ok({ status: 'PROCESSING' }),
  });
  const r = await run(['ppt', 'export', 'B', '--yes'], { fetch });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fetch.calls.filter((c) => c.method === 'POST').length, 1);
});

test('ppt export：互動確認期間別處已經匯出完成，就不再 POST', async () => {
  let gets = 0;
  const fetch = fakeFetch({
    'GET /v2/ppts/B/export': () => (++gets === 1 ? ok({ status: 'NOT_STARTED' }) : ok({ status: 'COMPLETED', download_url: 'https://dl.example/p.pptx' })),
    'POST /v2/ppts/B/export': ok({ status: 'PROCESSING' }),
  });
  const r = await run(['ppt', 'export', 'B'], { fetch, isTTY: true, confirm: async () => true });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fetch.calls.filter((c) => c.method === 'POST').length, 0);
  assert.match(r.stdout, /p\.pptx/);
});

test('ppt export：POST 被限流（429）時不自動重送', async () => {
  const fetch = fakeFetch({
    'GET /v2/ppts/B/export': ok({ status: 'NOT_STARTED' }),
    'POST /v2/ppts/B/export': apiError(429, 'RATE_LIMITED', 'slow', { 'Retry-After': '1' }),
  });
  const r = await run(['ppt', 'export', 'B', '--yes'], { fetch });
  assert.equal(r.code, 1);
  assert.equal(fetch.calls.filter((c) => c.method === 'POST').length, 1);
});

test('ppt export：COMPLETED 但沒有下載連結時 exit 1', async () => {
  const fetch = fakeFetch({ 'GET /v2/ppts/B/export': ok({ status: 'COMPLETED' }) });
  const r = await run(['ppt', 'export', 'B'], { fetch });
  assert.equal(r.code, 1);
  assert.doesNotMatch(r.stdout, /undefined/);
});

test('ppt create：回應缺少 task_id 時 exit 1，提醒先確認、不要直接重送', async () => {
  const fetch = fakeFetch({ 'POST /v2/ppts': ok({ livedoc_short_id: 'L' }) });
  const r = await run(['ppt', 'create', 'q', '--yes'], { fetch });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /不要直接重送/);
});

test('ppt create：被限流（429）時不自動重送', async () => {
  const fetch = fakeFetch({ 'POST /v2/ppts': apiError(429, 'RATE_LIMITED', 'slow', { 'Retry-After': '1' }) });
  const r = await run(['ppt', 'create', 'q', '--yes'], { fetch });
  assert.equal(r.code, 1);
  assert.equal(fetch.calls.length, 1);
});

test('ppt create --wait 依實際經過時間計算 --timeout', async () => {
  const fetch = fakeFetch({
    'POST /v2/ppts': ok({ task_id: 'T1', ppt_business_id: 'B1' }),
    'GET /v2/tasks/T1/historical': ok({ task_id: 'T1', task_status: 'RUNNING' }),
  });
  for (const [timeout, expected] of [['9', 9000], ['1', 1000]]) {
    const slept = [];
    const r = await run(['ppt', 'create', 'q', '--yes', '--wait', '--timeout', timeout], { fetch, sleep: async (ms) => { slept.push(ms); } });
    assert.equal(r.code, 1);
    assert.equal(slept.reduce((a, b) => a + b, 0), expected, 'timeout ' + timeout);
  }
});

// ===== doctor =====

test('doctor：無法辨識的 400 回應不算有效', async () => {
  const fetch = fakeFetch({ 'POST /v2/chat': new Response('Bad request', { status: 400 }) });
  const r = await run(['doctor'], { fetch });
  assert.equal(r.code, 1);
  assert.match(r.stdout + r.stderr, /無法確認/);
});

test('doctor --json 輸出 JSON', async () => {
  const fetch = fakeFetch({ 'POST /v2/chat': apiError(400, 'ARGUMENT_NOT_VALID', 'query is required') });
  const r = await run(['doctor', '--json'], { fetch, env: { FELO_API_KEY: 'fk-abcdefgh-zz99' } });
  assert.equal(r.code, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.valid, true);
  assert.equal(j.source, 'FELO_API_KEY');
  assert.equal(j.masked_key, 'fk-…zz99');
});

// ===== 佇列 =====

async function tmpQueue(t) {
  const base = await mkdtemp(join(tmpdir(), 'felo-v2-test-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  return join(base, 'queue');
}
function clock() {
  let t = 1_000_000;
  return { now: () => t, sleep: async (ms) => { t += ms; } };
}
const slotsIn = async (dir) => (await readdir(dir)).filter((n) => n.startsWith('slot-'));

test('名額被回收後，原持有者 release 不會刪掉新持有者的鎖', async (t) => {
  const dir = await tmpQueue(t);
  const c = clock();
  const A = createLimiter({ dir, maxConcurrent: 1, minIntervalMs: 0, pid: 1, now: c.now, sleep: c.sleep, isAlive: () => true });
  const a = await A.acquire();
  const B = createLimiter({ dir, maxConcurrent: 1, minIntervalMs: 0, staleMs: 1000, pid: 2, now: () => c.now() + 5000, sleep: c.sleep, isAlive: () => true });
  const b = await B.acquire();
  await a.release();
  assert.equal(JSON.parse(await readFile(join(dir, 'slot-0', 'owner.json'), 'utf8')).pid, 2);
  await b.release();
  assert.deepEqual(await slotsIn(dir), []);
});

test('等待 gate 也受 maxWaitMs 限制，逾時後釋放名額', async (t) => {
  const dir = await tmpQueue(t);
  await mkdir(join(dir, 'gate'), { recursive: true });
  const c = clock();
  const L = createLimiter({ dir, maxConcurrent: 1, minIntervalMs: 1000, maxWaitMs: 1000, pid: 1, now: c.now, sleep: c.sleep, isAlive: () => true });
  await assert.rejects(L.acquire(), (e) => e.code === 'QUEUE_TIMEOUT');
  assert.deepEqual(await slotsIn(dir), []);
});

test('佇列資料夾以 0700 權限建立', { skip: process.platform === 'win32' && 'Windows 的 NTFS 不支援 POSIX 權限位元（mode 固定為 0666 類）' }, async (t) => {
  const dir = await tmpQueue(t);
  const c = clock();
  const L = createLimiter({ dir, maxConcurrent: 1, minIntervalMs: 0, pid: 1, now: c.now, sleep: c.sleep, isAlive: () => true });
  const s = await L.acquire();
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  await s.release();
});

test('佇列資料夾是符號連結時拒絕使用', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'felo-v2-test-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  await mkdir(join(base, 'real'));
  try {
    await symlink(join(base, 'real'), join(base, 'queue'));
  } catch (e) {
    if (process.platform === 'win32' && (e.code === 'EPERM' || e.code === 'EACCES')) {
      t.skip('Windows 未開啟開發者模式或缺少建立符號連結的權限');
      return;
    }
    throw e;
  }
  const c = clock();
  const L = createLimiter({ dir: join(base, 'queue'), maxConcurrent: 1, minIntervalMs: 0, pid: 1, now: c.now, sleep: c.sleep, isAlive: () => true });
  await assert.rejects(L.acquire(), (e) => e.code === 'QUEUE_UNSAFE');
});

test('releaseAllSync 會清掉目前持有的名額（給 Ctrl-C 用）', async (t) => {
  const dir = await tmpQueue(t);
  const c = clock();
  const L = createLimiter({ dir, maxConcurrent: 2, minIntervalMs: 0, pid: 1, now: c.now, sleep: c.sleep, isAlive: () => true });
  await L.acquire();
  await L.acquire();
  L.releaseAllSync();
  assert.deepEqual(await slotsIn(dir), []);
});

// ===== bin =====

const BIN = fileURLToPath(new URL('../bin/felo-v2.js', import.meta.url));

test('bin：stdout 管線提早關閉（EPIPE）時安靜結束、exit 0', async () => {
  const child = spawn(process.execPath, [BIN, 'credits'], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, FELO_V2_QUEUE: 'off' } });
  child.stdout.destroy();
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.doesNotMatch(err, /EPIPE|Unhandled/);
  assert.equal(code, 0);
});

// ===== 終端機控制字元（自動資安審查）=====

const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;

test('API 內容裡的終端控制字元，在一般輸出時會被移除（推文、字幕、搜尋答案）', async () => {
  const evilTweet = { id: '1', content: 'hi\x1b]52;c;ZXZpbA==\x07evil\x1b[2J', author: { username: 'a\x1b[31mb' }, url: 'https://x.com/a/status/1' };
  const r1 = await run(['x', 'search', 'q', '--yes'], { fetch: fakeFetch({ 'POST /v2/x/tweet/search': ok({ total: 1, tweets: [evilTweet] }) }) });
  assert.equal(r1.code, 0, r1.stderr);
  assert.doesNotMatch(r1.stdout, CONTROL);
  assert.match(r1.stdout, /evil/);

  const r2 = await run(['youtube', 'dQw4w9WgXcQ'], { fetch: fakeFetch({ 'GET /v2/youtube/subtitling': ok({ title: 't&#27;[2J', contents: [{ text: '&#27;[31mred&#x9b;x&#7;' }] }) }) });
  assert.equal(r2.code, 0, r2.stderr);
  assert.doesNotMatch(r2.stdout, CONTROL);
  assert.match(r2.stdout, /red/);

  const r3 = await run(['search', 'q'], { fetch: fakeFetch({ 'POST /v2/chat': ok({ answer: 'fake\rreal\u009b31m', resources: [] }) }) });
  assert.doesNotMatch(r3.stdout, CONTROL);
});

test('錯誤訊息裡的終端控制字元也會被移除', async () => {
  const fetch = fakeFetch({ 'POST /v2/chat': apiError(400, 'BAD', 'oops\x1b[2J\x1b]0;title\x07') });
  const r = await run(['search', 'q'], { fetch });
  assert.equal(r.code, 1);
  assert.doesNotMatch(r.stderr, CONTROL);
});

test('--json 輸出保留原始資料（控制字元以 \\u 跳脫），仍是合法 JSON 且沒有原始控制字元', async () => {
  const answer = 'a\x1b[31mb\u009bc\x7fd';
  const r = await run(['search', 'q', '--json'], { fetch: fakeFetch({ 'POST /v2/chat': ok({ answer, resources: [] }) }) });
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stdout, CONTROL);
  assert.equal(JSON.parse(r.stdout).answer, answer);
});
