import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run, fakeFetch, ok, apiError } from './helpers.js';

const chatData = {
  id: 'c1', message_id: 'm1', answer: '這是答案',
  query_analysis: { queries: ['q1'] },
  resources: [{ link: 'https://a.example', title: '來源A', snippet: 's' }],
};

test('search 印出答案與來源，並送出 accept_language', async () => {
  const fetch = fakeFetch({ 'POST /v2/chat': ok(chatData) });
  const r = await run(['search', '台北天氣', '--lang', 'zh-TW'], { fetch });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(fetch.calls[0].body, { query: '台北天氣', accept_language: 'zh-TW' });
  assert.match(r.stdout, /這是答案/);
  assert.match(r.stdout, /來源A/);
  assert.match(r.stdout, /https:\/\/a\.example/);
});

test('search --json 輸出完整 data', async () => {
  const fetch = fakeFetch({ 'POST /v2/chat': ok(chatData) });
  const r = await run(['search', 'q', '--json'], { fetch });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), chatData);
});

test('多個字的查詢會合併成一句', async () => {
  const fetch = fakeFetch({ 'POST /v2/chat': ok(chatData) });
  await run(['search', 'hello', 'world'], { fetch });
  assert.equal(fetch.calls[0].body.query, 'hello world');
});

test('search 查詢超過 2000 字時不送出', async () => {
  const fetch = fakeFetch();
  const r = await run(['search', 'x'.repeat(2001)], { fetch });
  assert.equal(r.code, 2);
  assert.equal(fetch.calls.length, 0);
  assert.match(r.stderr, /2000/);
});

test('沒有金鑰時 exit 2，並說明三種設定方式', async () => {
  const r = await run(['search', 'q'], { env: {} });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /FELO_API_KEY/);
  assert.match(r.stderr, /~\/\.env/);
  assert.match(r.stderr, /--api-key/);
});

test('API 錯誤時 exit 1，印出代碼、request_id 與中文提示', async () => {
  const fetch = fakeFetch({ 'POST /v2/chat': apiError(402, 'INSUFFICIENT_CREDITS', 'Insufficient credits available') });
  const r = await run(['search', 'q'], { fetch });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /INSUFFICIENT_CREDITS/);
  assert.match(r.stderr, /req_err/);
  assert.match(r.stderr, /Pro 點數/);
});

test('錯誤訊息不會洩漏完整金鑰', async () => {
  const fetch = fakeFetch({ 'POST /v2/chat': apiError(401, 'INVALID_API_KEY', 'bad key') });
  const r = await run(['search', 'q'], { fetch, env: { FELO_API_KEY: 'fk-SECRET-VALUE-9999' } });
  assert.equal(r.code, 1);
  assert.doesNotMatch(r.stderr + r.stdout, /SECRET-VALUE/);
});

test('fetch 預設輸出 markdown，並印出內容', async () => {
  const fetch = fakeFetch({ 'POST /v2/web/extract': ok({ content: '# 標題\n內文' }) });
  const r = await run(['fetch', 'https://example.com/a', '--readability'], { fetch });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(fetch.calls[0].body, { url: 'https://example.com/a', output_format: 'markdown', with_readability: true });
  assert.match(r.stdout, /# 標題/);
});

test('fetch 可指定格式與 CSS selector', async () => {
  const fetch = fakeFetch({ 'POST /v2/web/extract': ok({ content: 'x' }) });
  await run(['fetch', 'https://e.com', '--format', 'text', '--selector', 'article', '--mode', 'fine', '--wait-for', '#x'], { fetch });
  assert.deepEqual(fetch.calls[0].body, { url: 'https://e.com', output_format: 'text', target_selector: 'article', crawl_mode: 'fine', wait_for_selector: '#x' });
});

test('youtube 接受完整網址，抽出 video_code', async () => {
  const fetch = fakeFetch({ 'GET /v2/youtube/subtitling': ok({ title: '影片', contents: [{ start: 1.5, duration: 2, text: '第一句' }] }) });
  const r = await run(['youtube', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10', '--lang', 'en', '--with-time'], { fetch });
  assert.equal(r.code, 0, r.stderr);
  const sp = fetch.calls[0].url.searchParams;
  assert.equal(sp.get('video_code'), 'dQw4w9WgXcQ');
  assert.equal(sp.get('language'), 'en');
  assert.equal(sp.get('with_time'), 'true');
  assert.match(r.stdout, /影片/);
  assert.match(r.stdout, /第一句/);
});

test('youtube 也接受 youtu.be 短網址與純 ID', async () => {
  for (const input of ['https://youtu.be/dQw4w9WgXcQ', 'dQw4w9WgXcQ', 'https://www.youtube.com/shorts/dQw4w9WgXcQ']) {
    const fetch = fakeFetch({ 'GET /v2/youtube/subtitling': ok({ title: 't', contents: [] }) });
    await run(['youtube', input], { fetch });
    assert.equal(fetch.calls[0].url.searchParams.get('video_code'), 'dQw4w9WgXcQ', input);
  }
});

test('mindmap 送出 query 與 layout，印出網址', async () => {
  const fetch = fakeFetch({ 'POST /v2/mindmap': ok({ resource_id: 'r', status: 'COMPLETED', livedoc_short_id: 'L', mindmap_url: 'https://felo.ai/mindmap/r' }) });
  const r = await run(['mindmap', 'AI 趨勢', '--layout', 'timeline'], { fetch });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(fetch.calls[0].body, { query: 'AI 趨勢', layout: 'TIMELINE' });
  assert.match(r.stdout, /https:\/\/felo\.ai\/mindmap\/r/);
});

test('mindmap 拒絕不存在的 layout', async () => {
  const fetch = fakeFetch();
  const r = await run(['mindmap', 'q', '--layout', 'spiral'], { fetch });
  assert.equal(r.code, 2);
  assert.equal(fetch.calls.length, 0);
  assert.match(r.stderr, /MIND_MAP/);
});

test('credits 列出每個指令的扣點規則', async () => {
  const r = await run(['credits']);
  assert.equal(r.code, 0);
  for (const s of ['/v2/chat', '限時免費', '不扣點', '10 點', '每筆', 'PRO 訂閱', '/api/v1']) assert.match(r.stdout, new RegExp(s.replace(/[/.]/g, '\\$&')), s);
});

test('doctor 用空查詢驗證金鑰（400 = 有效，不扣點），只顯示遮罩後的金鑰', async () => {
  const fetch = fakeFetch({ 'POST /v2/chat': apiError(400, 'ARGUMENT_NOT_VALID', 'query is required') });
  const r = await run(['doctor'], { fetch, env: { FELO_API_KEY: 'fk-abcdefgh-zz99' } });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(fetch.calls[0].body, { query: '' });
  assert.match(r.stdout, /fk-…zz99/);
  assert.match(r.stdout, /FELO_API_KEY/);
  assert.match(r.stdout, /有效/);
  assert.doesNotMatch(r.stdout, /abcdefgh/);
});

test('doctor 遇到 401 回報金鑰無效並 exit 1', async () => {
  const fetch = fakeFetch({ 'POST /v2/chat': apiError(401, 'INVALID_API_KEY', 'bad') });
  const r = await run(['doctor'], { fetch });
  assert.equal(r.code, 1);
  assert.match(r.stdout + r.stderr, /無效/);
});

test('未知指令 exit 2 並提示 --help', async () => {
  const r = await run(['bogus']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--help/);
});

test('--help 列出所有指令', async () => {
  const r = await run(['--help']);
  assert.equal(r.code, 0);
  for (const c of ['search', 'fetch', 'youtube', 'mindmap', 'x', 'ppt', 'credits', 'doctor']) assert.match(r.stdout, new RegExp('\\b' + c + '\\b'));
});

test('子指令 --help 顯示該指令的扣點說明', async () => {
  const r = await run(['search', '--help']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /扣點/);
  assert.match(r.stdout, /--lang/);
});

test('--version 印出 package.json 的版本', async () => {
  const r = await run(['--version']);
  assert.equal(r.code, 0);
  assert.match(r.stdout.trim(), /^\d+\.\d+\.\d+$/);
});

test('被限流時自動重試，並在 stderr 提示', async () => {
  let n = 0;
  const fetch = fakeFetch({ 'POST /v2/chat': () => (++n === 1 ? apiError(429, 'RATE_LIMITED', 'slow', { 'Retry-After': '1' }) : ok(chatData)) });
  const r = await run(['search', 'q'], { fetch });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /自動重試/);
  assert.match(r.stdout, /這是答案/);
});

test('CLI 的請求會經過 deps.limiter 排隊', async () => {
  const events = [];
  const limiter = { acquire: async () => { events.push('acquire'); return { release: async () => { events.push('release'); } }; } };
  const fetch = fakeFetch({ 'POST /v2/chat': ok(chatData) });
  const r = await run(['search', 'q'], { fetch, limiter });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(events, ['acquire', 'release']);
});

test('--help 說明排隊與限流機制', async () => {
  const r = await run(['--help']);
  assert.match(r.stdout, /排隊/);
  assert.match(r.stdout, /FELO_V2_MAX_CONCURRENT/);
  assert.match(r.stdout, /FELO_V2_MIN_INTERVAL_MS/);
  assert.match(r.stdout, /Retry-After/);
});

test('youtube 字幕裡的 HTML 實體（如 &#39;）會解碼成一般文字', async () => {
  const fetch = fakeFetch({ 'GET /v2/youtube/subtitling': ok({ title: 'Rock &amp; Roll', contents: [{ text: 'We&#39;re no strangers &quot;to&quot; &lt;love&gt; &#x2014; ok' }] }) });
  const r = await run(['youtube', 'dQw4w9WgXcQ'], { fetch });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /# Rock & Roll/);
  assert.match(r.stdout, /We're no strangers "to" <love> — ok/);
});

test('fetch：依實際回傳結構印出內文（markdown→content、text→text、html→html）', async () => {
  const cases = [
    ['markdown', { mode: 'markdown', title: 'T', content: '# 內文MD' }, '# 內文MD'],
    ['text', { mode: 'text', title: 'T', text: '純文字內文' }, '純文字內文'],
    ['html', { mode: 'html', title: 'T', html: '<p>網頁</p>' }, '<p>網頁</p>'],
  ];
  for (const [format, data, expected] of cases) {
    const fetch = fakeFetch({ 'POST /v2/web/extract': ok(data) });
    const r = await run(['fetch', 'https://e.com', '--format', format], { fetch });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), expected, format);
  }
});
