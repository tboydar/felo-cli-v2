import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run, fakeFetch, ok, apiError } from './helpers.js';

const tweets = (n) => ({
  total: n, has_next: true, next_cursor: 'CUR2',
  tweets: Array.from({ length: n }, (_, i) => ({
    id: 't' + i, content: '推文內容' + i, author: { user_id: 'u', username: 'someone' },
    created_at: '2026-12-01T00:00:00Z', url: 'https://x.com/someone/status/t' + i,
  })),
});

// ---------- X 搜尋：會扣點，需要同意 ----------

test('x search 沒有 --yes 且不是互動終端時拒絕，不發出請求', async () => {
  const fetch = fakeFetch();
  const r = await run(['x', 'search', 'AI'], { fetch, isTTY: false });
  assert.equal(r.code, 2);
  assert.equal(fetch.calls.length, 0);
  assert.match(r.stderr, /--yes/);
  assert.match(r.stderr, /每筆/);
});

test('x search 在互動終端會詢問，回答 no 就不送出', async () => {
  const fetch = fakeFetch();
  let asked = '';
  const r = await run(['x', 'search', 'AI'], { fetch, isTTY: true, confirm: async (m) => { asked = m; return false; } });
  assert.notEqual(r.code, 0);
  assert.equal(fetch.calls.length, 0);
  assert.match(asked, /點/);
});

test('x search 在互動終端回答 yes 才送出', async () => {
  const fetch = fakeFetch({ 'POST /v2/x/tweet/search': ok(tweets(1)) });
  const r = await run(['x', 'search', 'AI'], { fetch, isTTY: true, confirm: async () => true });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fetch.calls.length, 1);
});

test('x search --yes 預設 limit 10，印出推文並說明這次扣幾點', async () => {
  const fetch = fakeFetch({ 'POST /v2/x/tweet/search': ok(tweets(2)) });
  const r = await run(['x', 'search', 'AI', 'agents', '--yes'], { fetch });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(fetch.calls[0].body, { query: 'AI agents', limit: 10 });
  assert.match(r.stdout, /推文內容0/);
  assert.match(r.stdout, /https:\/\/x\.com\/someone\/status\/t1/);
  assert.match(r.stdout, /CUR2/);
  assert.match(r.stderr, /扣 2 點/);
});

test('x search 的 --since / --until 接受 ISO 日期或 Unix 秒數', async () => {
  const fetch = fakeFetch({ 'POST /v2/x/tweet/search': ok(tweets(0)) });
  await run(['x', 'search', 'q', '--yes', '--since', '2026-12-01T00:00:00Z', '--until', '1767225600', '--limit', '5', '--cursor', 'C1'], { fetch });
  assert.deepEqual(fetch.calls[0].body, {
    query: 'q', limit: 5, cursor: 'C1',
    since_time: Date.parse('2026-12-01T00:00:00Z') / 1000, until_time: 1767225600,
  });
});

test('x search 的 --limit 必須是正整數', async () => {
  const fetch = fakeFetch();
  const r = await run(['x', 'search', 'q', '--yes', '--limit', '0'], { fetch });
  assert.equal(r.code, 2);
  assert.equal(fetch.calls.length, 0);
});

test('x user-info 接受多個帳號並去掉 @', async () => {
  const fetch = fakeFetch({ 'POST /v2/x/user/info': ok({ total: 1, users: [{ username: 'OpenAI', display_name: 'OpenAI', followers_count: 5 }] }) });
  const r = await run(['x', 'user-info', '@elonmusk', 'OpenAI', '--yes'], { fetch });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(fetch.calls[0].body, { usernames: ['elonmusk', 'OpenAI'] });
  assert.match(r.stdout, /OpenAI/);
  assert.match(r.stderr, /扣 1 點/);
});

test('x user-search 送出 query', async () => {
  const fetch = fakeFetch({ 'POST /v2/x/user/search': ok({ total: 0, has_next: false, users: [] }) });
  const r = await run(['x', 'user-search', 'felo', '--yes'], { fetch });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(fetch.calls[0].body, { query: 'felo' });
});

test('x user-tweets 用帳號名稱，可加 --include-replies', async () => {
  const fetch = fakeFetch({ 'POST /v2/x/user/tweets': ok(tweets(1)) });
  const r = await run(['x', 'user-tweets', '@OpenAI', '--limit', '3', '--include-replies', '--yes'], { fetch });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(fetch.calls[0].body, { username: 'OpenAI', limit: 3, include_replies: true });
});

test('x user-tweets --id 改用 x_user_id', async () => {
  const fetch = fakeFetch({ 'POST /v2/x/user/tweets': ok(tweets(0)) });
  await run(['x', 'user-tweets', '44196397', '--id', '--yes'], { fetch });
  assert.deepEqual(fetch.calls[0].body, { x_user_id: '44196397', limit: 10 });
});

test('x replies 接受多個推文 ID，依回覆總數說明扣點', async () => {
  const fetch = fakeFetch({ 'POST /v2/x/tweet/replies': ok({ results: [
    { tweet_id: 'a', total: 2, has_next: false, replies: [{ id: 'r1', content: '回覆一', author: { username: 'p' } }, { id: 'r2', content: '回覆二', author: { username: 'q' } }] },
    { tweet_id: 'b', total: 1, has_next: false, replies: [{ id: 'r3', content: '回覆三', author: { username: 'r' } }] },
  ] }) });
  const r = await run(['x', 'replies', 'a', 'b', '--yes'], { fetch });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(fetch.calls[0].body, { tweet_ids: ['a', 'b'] });
  assert.match(r.stdout, /回覆三/);
  assert.match(r.stderr, /扣 3 點/);
});

test('X 回 403 X_SEARCH_PRO_REQUIRED 時說明需要 PRO 訂閱', async () => {
  const fetch = fakeFetch({ 'POST /v2/x/tweet/search': apiError(403, 'X_SEARCH_PRO_REQUIRED', 'PRO required') });
  const r = await run(['x', 'search', 'q', '--yes'], { fetch });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /PRO 訂閱/);
});

test('x 沒有子指令時顯示 x 的說明', async () => {
  const r = await run(['x']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /user-info/);
  assert.match(r.stderr, /replies/);
});

// ---------- PPT ----------

test('ppt themes 列出主題 ID 與名稱，不需要 --yes', async () => {
  const fetch = fakeFetch({ 'GET /v2/ppt-themes': ok({ total: 1, page: 1, size: 20, items: [{ id: 'th-1', title: '簡約', subtitle: 's', description: 'd' }] }) });
  const r = await run(['ppt', 'themes', '--keyword', '簡', '--lang', 'zh-Hant'], { fetch });
  assert.equal(r.code, 0, r.stderr);
  const sp = fetch.calls[0].url.searchParams;
  assert.equal(sp.get('keyword'), '簡');
  assert.equal(sp.get('lang'), 'zh-Hant');
  assert.match(r.stdout, /th-1/);
  assert.match(r.stdout, /簡約/);
});

test('ppt create 沒有 --yes 時拒絕，並說明官方未公布點數', async () => {
  const fetch = fakeFetch();
  const r = await run(['ppt', 'create', '介紹 Felo，5 頁'], { fetch });
  assert.equal(r.code, 2);
  assert.equal(fetch.calls.length, 0);
  assert.match(r.stderr, /未公布/);
});

test('ppt create --yes 送出 query 與主題，印出 task_id 與 ppt_business_id', async () => {
  const fetch = fakeFetch({ 'POST /v2/ppts': ok({ livedoc_short_id: 'L1', ppt_business_id: 'B1', task_id: 'T1' }) });
  const r = await run(['ppt', 'create', '介紹 Felo', '--theme', 'th-1', '--yes'], { fetch });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(fetch.calls[0].body, { query: '介紹 Felo', ppt_config: { ai_theme_id: 'th-1' } });
  assert.match(r.stdout, /T1/);
  assert.match(r.stdout, /B1/);
});

test('ppt create --wait 輪詢到 COMPLETED，印出投影片網址與匯出提示', async () => {
  let n = 0;
  const fetch = fakeFetch({
    'POST /v2/ppts': ok({ livedoc_short_id: 'L1', ppt_business_id: 'B1', task_id: 'T1' }),
    'GET /v2/tasks/T1/historical': () => (++n < 3
      ? ok({ task_id: 'T1', task_status: 'RUNNING', ppt_biz_id: 'B1', ppt_url: 'https://felo.ai/slides/B1' })
      : ok({ task_id: 'T1', task_status: 'COMPLETED', ppt_biz_id: 'B1', ppt_url: 'https://felo.ai/slides/B1', live_doc_url: 'https://felo.ai/livedoc/L1' })),
  });
  const slept = [];
  const r = await run(['ppt', 'create', 'q', '--yes', '--wait'], { fetch, sleep: async (ms) => { slept.push(ms); } });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(n, 3);
  assert.ok(slept.length >= 2);
  assert.match(r.stdout, /https:\/\/felo\.ai\/slides\/B1/);
  assert.match(r.stdout, /ppt export B1/);
});

test('ppt create --wait 遇到 FAILED 時 exit 1 並印出錯誤訊息', async () => {
  const fetch = fakeFetch({
    'POST /v2/ppts': ok({ livedoc_short_id: 'L1', ppt_business_id: 'B1', task_id: 'T1' }),
    'GET /v2/tasks/T1/historical': ok({ task_id: 'T1', task_status: 'FAILED', ppt_biz_id: 'B1', error_message: 'PPT generation failed' }),
  });
  const r = await run(['ppt', 'create', 'q', '--yes', '--wait'], { fetch });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /PPT generation failed/);
});

test('ppt create --wait 超過 --timeout 時 exit 1 並提示之後怎麼查', async () => {
  const fetch = fakeFetch({
    'POST /v2/ppts': ok({ livedoc_short_id: 'L1', ppt_business_id: 'B1', task_id: 'T1' }),
    'GET /v2/tasks/T1/historical': ok({ task_id: 'T1', task_status: 'RUNNING' }),
  });
  const r = await run(['ppt', 'create', 'q', '--yes', '--wait', '--timeout', '9'], { fetch });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /ppt result T1/);
});

test('ppt status 查詢任務狀態', async () => {
  const fetch = fakeFetch({ 'GET /v2/tasks/T9/status': ok({ status: 'RUNNING' }) });
  const r = await run(['ppt', 'status', 'T9'], { fetch });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /RUNNING/);
});

test('ppt result 顯示結果網址', async () => {
  const fetch = fakeFetch({ 'GET /v2/tasks/T9/historical': ok({ task_id: 'T9', task_status: 'COMPLETED', ppt_biz_id: 'B9', ppt_url: 'https://felo.ai/slides/B9' }) });
  const r = await run(['ppt', 'result', 'T9'], { fetch });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /COMPLETED/);
  assert.match(r.stdout, /https:\/\/felo\.ai\/slides\/B9/);
});

test('ID 含有斜線也只會打到 /v2/ 底下（路徑會編碼）', async () => {
  const fetch = fakeFetch();
  await run(['ppt', 'status', '../../api/v1/data/chat'], { fetch });
  assert.equal(fetch.calls.length, 1);
  assert.ok(fetch.calls[0].path.startsWith('/v2/tasks/'), fetch.calls[0].path);
});

test('ppt export：已經匯出過時只重新取得連結，不 POST、不需要 --yes', async () => {
  const fetch = fakeFetch({ 'GET /v2/ppts/B1/export': ok({ status: 'COMPLETED', download_url: 'https://dl.example/p.pptx', expires_at: '2026-12-16T05:00:00Z' }) });
  const r = await run(['ppt', 'export', 'B1'], { fetch });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fetch.calls.filter((c) => c.method === 'POST').length, 0);
  assert.match(r.stdout, /https:\/\/dl\.example\/p\.pptx/);
  assert.match(r.stderr, /不扣點/);
});

test('ppt export：還沒匯出且沒有 --yes 時拒絕，說明 10 點', async () => {
  const fetch = fakeFetch({ 'GET /v2/ppts/B1/export': ok({ status: 'NOT_STARTED' }) });
  const r = await run(['ppt', 'export', 'B1'], { fetch });
  assert.equal(r.code, 2);
  assert.equal(fetch.calls.filter((c) => c.method === 'POST').length, 0);
  assert.match(r.stderr, /10 點/);
});

test('ppt export --yes：POST 後輪詢到 COMPLETED 並印出下載連結', async () => {
  let gets = 0;
  const fetch = fakeFetch({
    'GET /v2/ppts/B1/export': () => (++gets === 1 ? ok({ status: 'NOT_STARTED' }) : gets === 2 ? ok({ status: 'PROCESSING' }) : ok({ status: 'COMPLETED', download_url: 'https://dl.example/new.pptx', expires_at: 'x' })),
    'POST /v2/ppts/B1/export': ok({ status: 'PROCESSING' }),
  });
  const r = await run(['ppt', 'export', 'B1', '--yes'], { fetch });
  assert.equal(r.code, 0, r.stderr);
  const post = fetch.calls.find((c) => c.method === 'POST');
  assert.deepEqual(post.body, {});
  assert.match(r.stdout, /https:\/\/dl\.example\/new\.pptx/);
});

test('ppt export：正在匯出中時不重複 POST，直接等結果', async () => {
  let gets = 0;
  const fetch = fakeFetch({
    'GET /v2/ppts/B1/export': () => (++gets === 1 ? ok({ status: 'PROCESSING' }) : ok({ status: 'COMPLETED', download_url: 'https://dl.example/p.pptx' })),
  });
  const r = await run(['ppt', 'export', 'B1'], { fetch });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fetch.calls.filter((c) => c.method === 'POST').length, 0);
});
