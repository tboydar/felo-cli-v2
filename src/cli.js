import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { createClient, FeloError } from './client.js';
import { resolveApiKey, maskKey } from './config.js';
import { COST, CREDIT_RULES, CHECKED_AT, BILLING_DOC } from './credits.js';
import { extractVideoId } from './youtube.js';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const POLL_MS = 3000;
const MINDMAP_LAYOUTS = ['MIND_MAP', 'LOGICAL_STRUCTURE', 'ORGANIZATION_STRUCTURE', 'CATALOG_ORGANIZATION', 'TIMELINE', 'FISHBONE'];
const FETCH_FORMATS = ['markdown', 'text', 'html'];
// 官方文件：FAILED / PENDING / EXPIRED / CANCELED 都是終止狀態；未知狀態視為還在跑
const TASK_TERMINAL = ['COMPLETED', 'FAILED', 'PENDING', 'EXPIRED', 'CANCELED'];
const DEFAULT_X_LIMIT = 10;
const DEFAULT_TIMEOUT_MS = 180_000;
// doctor 用空白查詢驗證金鑰時，伺服器回這些代碼代表「金鑰通過、參數錯誤」
const VALIDATION_CODES = ['ARGUMENT_NOT_VALID', 'INVALID_PARAMETER', 'MISSING_PARAMETER'];
const BOOLISH = /^(true|false|yes|no|y|n|on|off|1|0)$/i;
const CANCELLED = '已取消，未送出扣點請求。';
const NO_LIMIT_NOTE = '這支 API 沒有筆數上限參數，實際扣點取決於這次回傳幾筆（每筆 1 點）。';

class UsageError extends Error {}
class CliFailure extends Error {}

const MISSING_KEY = [
  '找不到 Felo API 金鑰。請用以下任一種方式設定：',
  '  1. 在指令後面加上 --api-key <金鑰>',
  '  2. 設定環境變數：export FELO_API_KEY=<金鑰>',
  '  3. 在 ~/.env 加一行：FELO_API_KEY=<金鑰>',
  '金鑰可以在 https://openapi.felo.ai/console/api-keys 建立。',
].join('\n');

const COMMON_OPTIONS = {
  json: { type: 'boolean', desc: '輸出完整 JSON（API 回傳的 data 欄位）' },
  'api-key': { type: 'string', desc: '指定金鑰（優先於 FELO_API_KEY 與 ~/.env）' },
  help: { type: 'boolean', short: 'h', desc: '顯示這個指令的說明' },
};
const YES_OPTION = {
  yes: { type: 'boolean', short: 'y', desc: '同意扣點並直接執行（非互動環境一定要加）' },
};

// ---------- 小工具 ----------

function joinText(positionals, label) {
  const text = positionals.join(' ').trim();
  if (!text) throw new UsageError('請提供' + label + '。');
  return text;
}

function checkLength(text, label) {
  if (text.length > 2000) throw new UsageError(label + '長度必須在 1 到 2000 字之間（目前 ' + text.length + ' 字）。');
}

function requireArg(positionals, label) {
  const v = positionals[0];
  if (!v) throw new UsageError('請提供' + label + '。');
  return v;
}

function positiveInt(value, name, max) {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) throw new UsageError(name + ' 必須是正整數（收到：' + value + '）。');
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw new UsageError(name + ' 必須是合理範圍內的正整數（收到：' + value.slice(0, 20) + (value.length > 20 ? '…' : '') + '）。');
  if (max !== undefined && n > max) throw new UsageError(name + ' 最大是 ' + max + '（收到：' + value + '）。');
  return n;
}

function unixSeconds(value, name) {
  if (value === undefined) return undefined;
  if (/^\d+$/.test(value)) {
    const n = Number(value);
    if (!Number.isSafeInteger(n)) throw new UsageError(name + ' 的數字太大（收到：' + value.slice(0, 20) + '…）。');
    return n;
  }
  const ms = Date.parse(value);
  const m = value.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) {
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) {
      throw new UsageError(name + ' 的日期不存在：' + value);
    }
  }
  if (Number.isNaN(ms)) throw new UsageError(name + ' 要用 Unix 秒數或 ISO 日期，例如 2026-12-01 或 2026-12-01T08:00:00+08:00（收到：' + value + '）。');
  return Math.floor(ms / 1000);
}

const stripAt = (s) => String(s).replace(/^@/, '');
const enc = (s) => encodeURIComponent(String(s));
const pad2 = (n) => String(n).padStart(2, '0');
const fmtTime = (sec) => Math.floor(sec / 60) + ':' + pad2(Math.floor(sec % 60));

// YouTube 字幕 API 會回 HTML 實體（例如 &#39;），轉回一般文字
const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decodeEntities(s) {
  return String(s ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      // 控制字元（例如 &#27; = ESC）不解碼，避免變成終端機控制序列
      const control = (code >= 0 && code <= 0x1f && code !== 9 && code !== 10) || (code >= 0x7f && code <= 0x9f);
      return Number.isFinite(code) && code <= 0x10ffff && !control ? String.fromCodePoint(code) : m;
    }
    return NAMED_ENTITIES[e.toLowerCase()] ?? m;
  });
}

// 回傳 'flag'（加了 --yes）或 'prompt'（互動確認過）；不同意則丟出錯誤
async function consent(ctx, message) {
  if (ctx.values.yes) return 'flag';
  if (ctx.deps.isTTY) {
    let yes = false;
    try { yes = await ctx.deps.confirm(message + '\n要繼續嗎？'); } catch { yes = false; }
    if (!yes) throw new CliFailure(CANCELLED);
    return 'prompt';
  }
  throw new UsageError(message + '\n同意的話，請加上 --yes 再執行一次。');
}

function costNotice(ctx, count) {
  if (count > 0) ctx.err('依官方規則，這次回傳 ' + count + ' 筆，扣 ' + count + ' 點 Felo Pro 點數。');
  else ctx.err('這次回傳 0 筆，依官方規則不扣點。');
}

function printTweets(ctx, list) {
  for (const t of list || []) {
    const who = t.author && t.author.username ? '@' + t.author.username : '';
    ctx.out([who, t.created_at].filter(Boolean).join(' · '));
    ctx.out(t.content || '');
    if (t.url) ctx.out(t.url);
    ctx.out('');
  }
}

function printUsers(ctx, users) {
  for (const u of users || []) {
    const line = ['@' + u.username, u.display_name, u.followers_count !== undefined ? u.followers_count + ' 位追蹤者' : '']
      .filter(Boolean).join(' · ');
    ctx.out(line);
    if (u.description) ctx.out('  ' + u.description);
  }
}

function printNext(ctx, data) {
  if (data && data.has_next && data.next_cursor) ctx.out('還有下一頁：加上 --cursor ' + data.next_cursor);
}

// 以實際經過時間計算期限（包含排隊與網路時間）
async function waitTask(ctx, taskId, timeoutSec) {
  const deadline = ctx.now() + timeoutSec * 1000;
  let last = '';
  for (;;) {
    const data = await ctx.client.request('GET', '/v2/tasks/' + enc(taskId) + '/historical');
    const status = data && data.task_status;
    if (TASK_TERMINAL.includes(status)) return data;
    if (status !== last) { ctx.err('PPT 生成中…（' + (status || '狀態未知') + '）'); last = status; }
    const remaining = deadline - ctx.now();
    if (remaining <= 0) break;
    await ctx.deps.sleep(Math.min(POLL_MS, remaining));
  }
  throw new CliFailure('等待超過 ' + timeoutSec + ' 秒仍未完成。任務可能還在跑，之後可以用 felo-v2 ppt result ' + taskId + ' 查詢。');
}

function printTaskResult(ctx, data) {
  if (ctx.values.json) { ctx.printJson(data); return data.task_status === 'COMPLETED' ? 0 : 1; }
  if (data.task_status === 'COMPLETED') {
    ctx.out('PPT 已完成');
    if (data.ppt_url) ctx.out('投影片：' + data.ppt_url);
    if (data.live_doc_url) ctx.out('LiveDoc：' + data.live_doc_url);
    if (data.ai_page_html) ctx.out('網頁版：' + data.ai_page_html);
    if (data.ppt_biz_id) ctx.out('匯出 PPTX：felo-v2 ppt export ' + data.ppt_biz_id + ' --yes（' + COST.pptExport + '）');
    return 0;
  }
  ctx.err('PPT 任務已結束，狀態：' + data.task_status + (data.error_message ? '，原因：' + data.error_message : ''));
  if (data.live_doc_url) ctx.err('LiveDoc：' + data.live_doc_url);
  return 1;
}

async function waitExport(ctx, path, state, timeoutSec) {
  const deadline = ctx.now() + timeoutSec * 1000;
  let st = state;
  for (;;) {
    if (st && (st.status === 'COMPLETED' || st.status === 'FAILED')) return st;
    const remaining = deadline - ctx.now();
    if (remaining <= 0) break;
    await ctx.deps.sleep(Math.min(POLL_MS, remaining));
    st = await ctx.client.request('GET', path);
  }
  throw new CliFailure('等待匯出超過 ' + timeoutSec + ' 秒。之後可以再執行同一個 ppt export 指令取得結果（會先查狀態，處理中不會重複扣點）。');
}

function printExport(ctx, st) {
  if (!st.download_url) {
    throw new CliFailure('匯出狀態是 COMPLETED，但回應沒有下載連結。可以再執行一次同一個指令重新取得（已完成的匯出不會再扣點）。');
  }
  if (ctx.values.json) { ctx.printJson(st); return 0; }
  ctx.out('下載連結（30 分鐘內有效）：' + st.download_url);
  if (st.expires_at) ctx.out('到期時間：' + st.expires_at);
  return 0;
}

// ---------- 指令 ----------

const COMMANDS = {
  search: {
    usage: 'felo-v2 search <問題> [--lang zh-TW]',
    summary: '搜尋網路並產生附來源的答案（POST /v2/chat）。',
    cost: COST.search,
    options: { lang: { type: 'string', desc: '回答語言，例如 zh-TW、en、ja（對應 accept_language）' } },
    async run(ctx) {
      const query = joinText(ctx.positionals, '要搜尋的問題');
      checkLength(query, '問題');
      const body = { query };
      if (ctx.values.lang) body.accept_language = ctx.values.lang;
      const data = await ctx.client.request('POST', '/v2/chat', { body });
      if (ctx.values.json) return ctx.printJson(data);
      ctx.out(data.answer || '');
      const res = data.resources || [];
      if (res.length) {
        ctx.out('');
        ctx.out('來源：');
        res.forEach((r, i) => { ctx.out((i + 1) + '. ' + (r.title || r.link)); ctx.out('   ' + r.link); });
      }
    },
  },

  fetch: {
    usage: 'felo-v2 fetch <網址> [--format markdown|text|html] [--readability] [--selector CSS]',
    summary: '擷取網頁內容（POST /v2/web/extract），預設輸出 Markdown。',
    cost: COST.fetch, maxArgs: 1,
    options: {
      format: { type: 'string', desc: '輸出格式：markdown（預設）、text、html' },
      readability: { type: 'boolean', desc: '只抓主要內文，去掉側欄、廣告等雜訊' },
      selector: { type: 'string', desc: '只擷取符合這個 CSS selector 的區塊，例如 article' },
      'wait-for': { type: 'string', desc: '等到這個 CSS selector 出現才擷取（動態網頁用）' },
      mode: { type: 'string', desc: 'fast（預設，較快）或 fine（較精細，較慢）' },
    },
    async run(ctx) {
      const url = requireArg(ctx.positionals, '網址');
      const format = ctx.values.format || 'markdown';
      if (!FETCH_FORMATS.includes(format)) throw new UsageError('--format 只能是：' + FETCH_FORMATS.join('、'));
      if (ctx.values.mode && !['fast', 'fine'].includes(ctx.values.mode)) throw new UsageError('--mode 只能是 fast 或 fine');
      const body = { url, output_format: format };
      if (ctx.values.readability) body.with_readability = true;
      if (ctx.values.selector) body.target_selector = ctx.values.selector;
      if (ctx.values.mode) body.crawl_mode = ctx.values.mode;
      if (ctx.values['wait-for']) body.wait_for_selector = ctx.values['wait-for'];
      const data = await ctx.client.request('POST', '/v2/web/extract', { body });
      // 實測（2026-12-16）：markdown 放在 data.content，text 放在 data.text，html 放在 data.html
      const extracted = data && [data[format], data.content, data.text, data.html].find((v) => typeof v === 'string');
      if (ctx.values.json || extracted === undefined) return ctx.printJson(data);
      ctx.out(extracted);
    },
  },

  youtube: {
    usage: 'felo-v2 youtube <YouTube 網址或影片 ID> [--lang en] [--with-time]',
    summary: '取得 YouTube 影片現有的字幕（GET /v2/youtube/subtitling）。',
    cost: COST.youtube, maxArgs: 1,
    options: {
      lang: { type: 'string', desc: '字幕語言，例如 en、zh-TW、zh-CN' },
      'with-time': { type: 'boolean', desc: '每一句加上時間戳' },
    },
    async run(ctx) {
      const input = requireArg(ctx.positionals, 'YouTube 網址或影片 ID');
      const videoCode = extractVideoId(input);
      if (!videoCode) throw new UsageError('看不出影片 ID：' + input + '\n請給 YouTube 網址（watch?v=、youtu.be、shorts）或 11 碼的影片 ID。');
      const data = await ctx.client.request('GET', '/v2/youtube/subtitling', {
        query: { video_code: videoCode, language: ctx.values.lang, with_time: ctx.values['with-time'] ? true : undefined },
      });
      if (ctx.values.json) return ctx.printJson(data);
      if (data.title) ctx.out('# ' + decodeEntities(data.title));
      for (const c of data.contents || []) {
        const text = decodeEntities(c.text);
        ctx.out(typeof c.start === 'number' ? '[' + fmtTime(c.start) + '] ' + text : text);
      }
    },
  },

  mindmap: {
    usage: 'felo-v2 mindmap <主題或問題> [--layout timeline]',
    summary: '用主題產生心智圖（POST /v2/mindmap），會存進 LiveDoc。',
    cost: COST.mindmap,
    options: {
      layout: { type: 'string', desc: '版型：' + MINDMAP_LAYOUTS.join('、') + '（大小寫不拘，可用 - 代替 _）' },
      livedoc: { type: 'string', desc: '存進指定的 LiveDoc（livedoc_short_id）；不填會自動新建' },
    },
    async run(ctx) {
      const query = joinText(ctx.positionals, '主題');
      checkLength(query, '主題');
      const body = { query };
      if (ctx.values.layout) {
        const layout = ctx.values.layout.toUpperCase().replace(/-/g, '_');
        if (!MINDMAP_LAYOUTS.includes(layout)) throw new UsageError('--layout 只能是：' + MINDMAP_LAYOUTS.join('、'));
        body.layout = layout;
      }
      if (ctx.values.livedoc) body.livedoc_short_id = ctx.values.livedoc;
      const data = await ctx.client.request('POST', '/v2/mindmap', { body });
      if (ctx.values.json) return ctx.printJson(data);
      ctx.out('心智圖：' + data.mindmap_url);
      if (data.livedoc_short_id) ctx.out('LiveDoc：' + data.livedoc_short_id);
      if (data.resource_id) ctx.out('resource_id：' + data.resource_id);
    },
  },

  'x user-info': {
    usage: 'felo-v2 x user-info <帳號...> --yes',
    summary: '查詢一個或多個 X 帳號的基本資料（POST /v2/x/user/info）。',
    cost: COST.x, charges: true, options: {},
    async run(ctx) {
      if (!ctx.positionals.length) throw new UsageError('請提供至少一個 X 帳號。');
      const usernames = ctx.positionals.map(stripAt);
      await consent(ctx, 'X API 會扣 Felo Pro 點數：' + COST.x + '\n這次查 ' + usernames.length + ' 個帳號，最多扣 ' + usernames.length + ' 點。');
      const data = await ctx.client.request('POST', '/v2/x/user/info', { body: { usernames } });
      costNotice(ctx, (data.users || []).length);
      if (ctx.values.json) return ctx.printJson(data);
      printUsers(ctx, data.users);
    },
  },

  'x user-search': {
    usage: 'felo-v2 x user-search <關鍵字> [--cursor C] --yes',
    summary: '用關鍵字搜尋 X 帳號（POST /v2/x/user/search）。',
    cost: COST.x, charges: true,
    options: { cursor: { type: 'string', desc: '下一頁的 cursor（上一次結果會提供）' } },
    async run(ctx) {
      const query = joinText(ctx.positionals, '關鍵字');
      const body = { query };
      if (ctx.values.cursor) body.cursor = ctx.values.cursor;
      await consent(ctx, 'X API 會扣 Felo Pro 點數：' + COST.x + '\n' + NO_LIMIT_NOTE);
      const data = await ctx.client.request('POST', '/v2/x/user/search', { body });
      costNotice(ctx, (data.users || []).length);
      if (ctx.values.json) return ctx.printJson(data);
      printUsers(ctx, data.users);
      printNext(ctx, data);
    },
  },

  'x user-tweets': {
    usage: 'felo-v2 x user-tweets <帳號> [--limit 10] [--include-replies] [--id] --yes',
    maxArgs: 1,
    summary: '取得某個 X 帳號的推文（POST /v2/x/user/tweets）。',
    cost: COST.x, charges: true,
    options: {
      limit: { type: 'string', desc: '最多幾則（預設 ' + DEFAULT_X_LIMIT + '，用來控制扣點）' },
      cursor: { type: 'string', desc: '下一頁的 cursor' },
      'include-replies': { type: 'boolean', desc: '包含回覆' },
      id: { type: 'boolean', desc: '把參數當作數字 user ID（x_user_id），而不是帳號名稱' },
    },
    async run(ctx) {
      const who = requireArg(ctx.positionals, 'X 帳號');
      const body = ctx.values.id ? { x_user_id: who } : { username: stripAt(who) };
      body.limit = positiveInt(ctx.values.limit, '--limit') ?? DEFAULT_X_LIMIT;
      if (ctx.values.cursor) body.cursor = ctx.values.cursor;
      if (ctx.values['include-replies']) body.include_replies = true;
      await consent(ctx, 'X API 會扣 Felo Pro 點數：' + COST.x + '\n這次最多 ' + body.limit + ' 則，最多扣 ' + body.limit + ' 點。');
      const data = await ctx.client.request('POST', '/v2/x/user/tweets', { body });
      costNotice(ctx, (data.tweets || []).length);
      if (ctx.values.json) return ctx.printJson(data);
      printTweets(ctx, data.tweets);
      printNext(ctx, data);
    },
  },

  'x search': {
    usage: 'felo-v2 x search <關鍵字> [--limit 10] [--since 2026-12-01] [--until ...] --yes',
    summary: '搜尋 X 推文，支援 X 進階搜尋語法（POST /v2/x/tweet/search）。',
    cost: COST.x, charges: true,
    options: {
      limit: { type: 'string', desc: '最多幾則（預設 ' + DEFAULT_X_LIMIT + '，用來控制扣點）' },
      since: { type: 'string', desc: '起始時間：Unix 秒數或 ISO 日期' },
      until: { type: 'string', desc: '結束時間：Unix 秒數或 ISO 日期' },
      cursor: { type: 'string', desc: '下一頁的 cursor' },
      type: { type: 'string', desc: '查詢類型（對應 query_type）' },
    },
    async run(ctx) {
      const query = joinText(ctx.positionals, '關鍵字');
      const body = { query, limit: positiveInt(ctx.values.limit, '--limit') ?? DEFAULT_X_LIMIT };
      if (ctx.values.cursor) body.cursor = ctx.values.cursor;
      if (ctx.values.type) body.query_type = ctx.values.type;
      const since = unixSeconds(ctx.values.since, '--since');
      const until = unixSeconds(ctx.values.until, '--until');
      if (since !== undefined) body.since_time = since;
      if (until !== undefined) body.until_time = until;
      await consent(ctx, 'X API 會扣 Felo Pro 點數：' + COST.x + '\n這次最多 ' + body.limit + ' 則，最多扣 ' + body.limit + ' 點。');
      const data = await ctx.client.request('POST', '/v2/x/tweet/search', { body });
      costNotice(ctx, (data.tweets || []).length);
      if (ctx.values.json) return ctx.printJson(data);
      printTweets(ctx, data.tweets);
      printNext(ctx, data);
    },
  },

  'x replies': {
    usage: 'felo-v2 x replies <推文ID...> [--cursor C] --yes',
    summary: '取得推文底下的回覆（POST /v2/x/tweet/replies）。',
    cost: COST.x, charges: true,
    options: {
      cursor: { type: 'string', desc: '下一頁的 cursor' },
      since: { type: 'string', desc: '起始時間：Unix 秒數或 ISO 日期' },
      until: { type: 'string', desc: '結束時間：Unix 秒數或 ISO 日期' },
    },
    async run(ctx) {
      if (!ctx.positionals.length) throw new UsageError('請提供至少一個推文 ID。');
      const body = { tweet_ids: ctx.positionals.map(String) };
      if (ctx.values.cursor) body.cursor = ctx.values.cursor;
      const since = unixSeconds(ctx.values.since, '--since');
      const until = unixSeconds(ctx.values.until, '--until');
      if (since !== undefined) body.since_time = since;
      if (until !== undefined) body.until_time = until;
      await consent(ctx, 'X API 會扣 Felo Pro 點數：' + COST.x + '\n' + NO_LIMIT_NOTE);
      const data = await ctx.client.request('POST', '/v2/x/tweet/replies', { body });
      const results = data.results || [];
      costNotice(ctx, results.reduce((n, r) => n + (r.replies || []).length, 0));
      if (ctx.values.json) return ctx.printJson(data);
      for (const r of results) {
        ctx.out('== 推文 ' + r.tweet_id + ' 的回覆（共 ' + (r.total ?? (r.replies || []).length) + ' 則）==');
        printTweets(ctx, r.replies);
        printNext(ctx, r);
      }
    },
  },

  'ppt themes': {
    usage: 'felo-v2 ppt themes [--keyword 關鍵字] [--lang zh-Hant] [--page 1] [--size 20]',
    summary: '列出可用的簡報主題，主題 ID 用在 ppt create --theme（GET /v2/ppt-themes）。',
    cost: COST.pptQuery,
    options: {
      keyword: { type: 'string', desc: '用標題關鍵字篩選' },
      lang: { type: 'string', desc: '主題名稱的語言，例如 en、zh-Hans（官方預設 en）' },
      type: { type: 'string', desc: '主題類型，例如 default、custom' },
      page: { type: 'string', desc: '頁數，從 1 開始' },
      size: { type: 'string', desc: '每頁幾筆，最多 100' },
    },
    async run(ctx) {
      const data = await ctx.client.request('GET', '/v2/ppt-themes', {
        query: {
          keyword: ctx.values.keyword, lang: ctx.values.lang, type: ctx.values.type,
          page: positiveInt(ctx.values.page, '--page'), size: positiveInt(ctx.values.size, '--size', 100),
        },
      });
      if (ctx.values.json) return ctx.printJson(data);
      for (const t of data.items || []) ctx.out(t.id + '  ' + t.title + (t.subtitle ? ' — ' + t.subtitle : ''));
      ctx.out('共 ' + (data.total ?? (data.items || []).length) + ' 個主題（第 ' + (data.page ?? 1) + ' 頁）');
    },
  },

  'ppt create': {
    usage: 'felo-v2 ppt create <簡報需求> [--theme 主題ID] [--wait] --yes',
    summary: '建立 PPT 生成任務（POST /v2/ppts）。加 --wait 會等到完成。',
    cost: COST.pptCreate, charges: true,
    options: {
      theme: { type: 'string', desc: '主題 ID（用 ppt themes 查）' },
      livedoc: { type: 'string', desc: '放進指定的 LiveDoc；不填會自動新建' },
      wait: { type: 'boolean', desc: '等任務完成再結束，並印出投影片網址' },
      timeout: { type: 'string', desc: '--wait 最多等幾秒（預設 600）' },
    },
    async run(ctx) {
      const query = joinText(ctx.positionals, '簡報需求');
      const timeout = positiveInt(ctx.values.timeout, '--timeout') ?? 600;
      const body = { query };
      if (ctx.values.theme) body.ppt_config = { ai_theme_id: ctx.values.theme };
      if (ctx.values.livedoc) body.livedoc_short_id = ctx.values.livedoc;
      await consent(ctx, 'PPT 生成：' + COST.pptCreate);
      const created = await ctx.client.request('POST', '/v2/ppts', { body, retry429: false });
      if (!created || typeof created.task_id !== 'string' || !created.task_id) {
        throw new CliFailure('Felo 的回應裡沒有 task_id。請求可能已經被受理並扣點，請先到 https://felo.ai 確認是否已有這份簡報，不要直接重送。');
      }
      if (!ctx.values.wait) {
        if (ctx.values.json) return ctx.printJson(created);
        ctx.out('已建立 PPT 任務');
        ctx.out('  task_id：' + created.task_id);
        ctx.out('  ppt_business_id：' + created.ppt_business_id);
        if (created.livedoc_short_id) ctx.out('  livedoc_short_id：' + created.livedoc_short_id);
        ctx.out('查進度：felo-v2 ppt result ' + created.task_id);
        return 0;
      }
      ctx.err('已建立 PPT 任務 ' + created.task_id + '，等待完成中…');
      const done = await waitTask(ctx, created.task_id, timeout);
      return printTaskResult(ctx, done);
    },
  },

  'ppt status': {
    usage: 'felo-v2 ppt status <task_id>',
    maxArgs: 1,
    summary: '查詢 PPT 任務目前狀態（GET /v2/tasks/{task_id}/status）。',
    cost: COST.pptQuery, options: {},
    async run(ctx) {
      const id = requireArg(ctx.positionals, 'task_id');
      const data = await ctx.client.request('GET', '/v2/tasks/' + enc(id) + '/status');
      if (ctx.values.json) return ctx.printJson(data);
      ctx.out('狀態：' + data.status);
    },
  },

  'ppt result': {
    usage: 'felo-v2 ppt result <task_id>',
    maxArgs: 1,
    summary: '查詢 PPT 任務結果與網址（GET /v2/tasks/{task_id}/historical）。',
    cost: COST.pptQuery, options: {},
    async run(ctx) {
      const id = requireArg(ctx.positionals, 'task_id');
      const data = await ctx.client.request('GET', '/v2/tasks/' + enc(id) + '/historical');
      if (ctx.values.json) return ctx.printJson(data);
      ctx.out('狀態：' + data.task_status);
      if (data.ppt_url) ctx.out('投影片：' + data.ppt_url);
      if (data.live_doc_url) ctx.out('LiveDoc：' + data.live_doc_url);
      if (data.ai_page_html) ctx.out('網頁版：' + data.ai_page_html);
      if (data.error_message) ctx.out('訊息：' + data.error_message);
      if (data.task_status === 'COMPLETED' && data.ppt_biz_id) ctx.out('匯出 PPTX：felo-v2 ppt export ' + data.ppt_biz_id + ' --yes');
    },
  },

  'ppt export': {
    usage: 'felo-v2 ppt export <ppt_business_id> [--timeout 300] [--yes]',
    maxArgs: 1,
    summary: '匯出 PPTX 並取得下載連結。已匯出過的只會重新取得連結，不重複扣點。',
    cost: COST.pptExport, charges: true,
    options: { timeout: { type: 'string', desc: '最多等幾秒（預設 300）' } },
    async run(ctx) {
      const id = requireArg(ctx.positionals, 'ppt_business_id');
      const timeout = positiveInt(ctx.values.timeout, '--timeout') ?? 300;
      const path = '/v2/ppts/' + enc(id) + '/export';
      const get = () => ctx.client.request('GET', path);
      const post = () => ctx.client.request('POST', path, { body: {}, retry429: false });
      const unknown = (st) => new CliFailure('無法確認這份 PPT 的匯出狀態（收到：' + JSON.stringify(st && st.status !== undefined ? st.status : null) + '）。為了避免重複扣點，沒有送出匯出請求。');
      const canStart = (st) => st && (st.status === 'NOT_STARTED' || st.status === 'FAILED');

      let st = await get();
      if (st && st.status === 'COMPLETED') {
        ctx.err('這份 PPT 已經匯出過，這次只重新取得下載連結，不扣點。');
        return printExport(ctx, st);
      }
      if (st && st.status === 'PROCESSING') {
        ctx.err('這份 PPT 正在匯出中，不重複送出，直接等待結果。');
      } else if (canStart(st)) {
        const how = await consent(ctx, '匯出 PPTX：' + COST.pptExport);
        if (how === 'prompt') {
          // 互動確認可能花了一段時間：送出前再查一次，避免別處已完成又重複扣點
          st = await get();
          if (st && st.status === 'COMPLETED') {
            ctx.err('確認期間這份 PPT 已經匯出完成，只取得下載連結，不扣點。');
            return printExport(ctx, st);
          }
          if (st && st.status === 'PROCESSING') ctx.err('這份 PPT 已經在匯出中，不重複送出。');
          else if (canStart(st)) st = await post();
          else throw unknown(st);
        } else {
          st = await post();
        }
      } else {
        throw unknown(st);
      }
      st = await waitExport(ctx, path, st, timeout);
      if (st.status === 'FAILED') throw new CliFailure('匯出失敗。失敗的匯出可以重新送出：felo-v2 ppt export ' + id + ' --yes');
      return printExport(ctx, st);
    },
  },

  credits: {
    usage: 'felo-v2 credits',
    summary: '列出每個指令會不會扣 Felo Pro 點數。',
    cost: '這個指令不呼叫 API。',
    needsKey: false, options: {},
    async run(ctx) {
      if (ctx.values.json) return ctx.printJson({ checked_at: CHECKED_AT, source: BILLING_DOC, rules: CREDIT_RULES });
      ctx.out('Felo Pro 點數扣點規則（整理自官方文件，' + CHECKED_AT + ' 查證）');
      ctx.out('');
      for (const r of CREDIT_RULES) {
        ctx.out('• ' + r.command + '   ' + r.endpoint);
        ctx.out('  ' + r.rule);
      }
      ctx.out('');
      ctx.out('本工具只呼叫 /v2/*（Felo Pro 點數），不會呼叫 /api/v1/* 或 /v1/beta/*（平台餘額）。');
      ctx.out('規則可能變動，以官方文件為準：' + BILLING_DOC);
    },
  },

  doctor: {
    usage: 'felo-v2 doctor [--json]',
    summary: '檢查目前使用哪一把金鑰、金鑰是否有效。',
    cost: '送出空白查詢，伺服器在驗證參數時就會拒絕（400）；/v2/chat 目前官方也標示限時免費。',
    options: {},
    async run(ctx) {
      const report = { source: ctx.keyInfo.source, masked_key: maskKey(ctx.keyInfo.key), valid: null, code: null };
      let hint;
      try {
        await ctx.client.request('POST', '/v2/chat', { body: { query: '' } });
        report.valid = true;
      } catch (e) {
        if (e instanceof FeloError && e.httpStatus === 400 && VALIDATION_CODES.includes(e.code)) {
          report.valid = true;
        } else if (e instanceof FeloError && e.httpStatus === 401) {
          report.valid = false;
          report.code = e.code;
          hint = e.hint;
        } else {
          report.code = (e && e.code) || 'UNKNOWN';
          report.error = e && e.message;
        }
      }
      if (ctx.values.json) { ctx.printJson(report); return report.valid === true ? 0 : 1; }
      ctx.out('金鑰來源：' + report.source);
      ctx.out('金鑰：' + report.masked_key);
      if (report.valid === true) {
        ctx.out('驗證結果：有效（空白查詢被判定為參數錯誤 400，代表金鑰已通過驗證）');
        return 0;
      }
      if (report.valid === false) {
        ctx.out('驗證結果：無效（' + report.code + '）');
        if (hint) ctx.err(hint);
        return 1;
      }
      ctx.out('驗證結果：無法確認（' + report.code + (report.error ? '：' + report.error : '') + '）');
      return 1;
    },
  },
};

const GROUPS = {
  x: { title: 'X（Twitter）資料，全部會扣 Felo Pro 點數', subs: ['user-info', 'user-search', 'user-tweets', 'search', 'replies'] },
  ppt: { title: 'AI 簡報', subs: ['themes', 'create', 'status', 'result', 'export'] },
};

// ---------- 說明文字 ----------

function mainHelp() {
  return [
    'felo-v2 ' + VERSION + ' — 只用 Felo Pro 點數（/v2 API）的命令列工具',
    '',
    '用法：felo-v2 <指令> [參數] [選項]',
    '',
    '不扣點／限時免費：',
    '  search <問題>              搜尋並產生附來源的答案',
    '  fetch <網址>               擷取網頁內容（預設 Markdown）',
    '  youtube <網址或ID>         取得 YouTube 字幕',
    '  mindmap <主題>             產生心智圖',
    '',
    '會扣 Pro 點數（執行前會詢問，或加 --yes）：',
    '  x user-info <帳號...>      X 帳號資料，每筆 1 點',
    '  x user-search <關鍵字>     搜尋 X 帳號，每筆 1 點',
    '  x user-tweets <帳號>       某帳號的推文，每筆 1 點',
    '  x search <關鍵字>          搜尋推文，每筆 1 點',
    '  x replies <推文ID...>      推文的回覆，每筆 1 點',
    '  ppt create <需求>          生成簡報（官方未公布點數）',
    '  ppt export <ppt_id>        匯出 PPTX（每次新匯出 10 點）',
    '',
    '查詢：',
    '  ppt themes                 簡報主題列表',
    '  ppt status <task_id>       任務狀態',
    '  ppt result <task_id>       任務結果與網址',
    '',
    '工具：',
    '  credits                    列出所有指令的扣點規則',
    '  doctor                     檢查金鑰（不扣點）',
    '',
    '共通選項：--json  --api-key <金鑰>  -h, --help  --version',
    '每個指令都可以加 --help 看詳細說明，例如：felo-v2 search --help',
    '',
    '金鑰順序：--api-key → 環境變數 FELO_API_KEY → ~/.env 裡的 FELO_API_KEY',
    '',
    '排隊與限流（同一台電腦上所有 felo-v2 共用，避免一次送出大量請求）：',
    '  FELO_V2_MAX_CONCURRENT     同時最多幾個請求（預設 2）；額滿時會排隊並提示',
    '  FELO_V2_MIN_INTERVAL_MS    兩次請求之間至少間隔幾毫秒（預設 1000）',
    '  FELO_V2_QUEUE=off          關閉排隊',
    '  FELO_V2_TIMEOUT_MS         單一請求最多等幾毫秒（預設 180000）',
    '  被限流（HTTP 429）時，會依 Retry-After 自動等待並重試，最多 3 次（等待超過 120 秒就不自動重試）；',
    '  ppt create、ppt export 被限流時不自動重送；其他錯誤一律不重試，避免重複扣點。',
    '  排隊資料夾：~/.cache/felo-v2/queue',
    '本工具只呼叫 /v2/*，不會呼叫 /api/v1/* 或 /v1/beta/*（平台餘額）。',
  ].join('\n');
}

function groupHelp(group) {
  const g = GROUPS[group];
  const lines = ['felo-v2 ' + group + ' — ' + g.title, '', '子指令：'];
  for (const s of g.subs) {
    const spec = COMMANDS[group + ' ' + s];
    lines.push('  ' + spec.usage);
    lines.push('      ' + spec.summary);
  }
  lines.push('', '詳細說明：felo-v2 ' + group + ' <子指令> --help');
  return lines.join('\n');
}

function optionLine(name, o) {
  const flag = (o.short ? '-' + o.short + ', ' : '') + '--' + name + (o.type === 'string' ? ' <值>' : '');
  return '  ' + flag.padEnd(24) + o.desc;
}

function commandHelp(name, spec) {
  const lines = ['用法：' + spec.usage, '', '說明：' + spec.summary, '扣點：' + spec.cost, '', '選項：'];
  const all = { ...spec.options, ...(spec.charges ? YES_OPTION : {}), ...COMMON_OPTIONS };
  for (const [k, o] of Object.entries(all)) lines.push(optionLine(k, o));
  return lines.join('\n');
}

function formatFeloError(e) {
  const lines = ['錯誤：' + e.message];
  if (e.code) lines.push('  代碼：' + e.code + (e.status ? '（HTTP ' + e.status + '）' : ''));
  if (e.requestId) lines.push('  request_id：' + e.requestId);
  if (e.hint) lines.push('  說明：' + e.hint);
  return lines.join('\n');
}

function parseOptions(spec) {
  const all = { ...spec.options, ...(spec.charges ? YES_OPTION : {}), ...COMMON_OPTIONS };
  const out = {};
  for (const [k, o] of Object.entries(all)) {
    out[k] = { type: o.type };
    if (o.short) out[k].short = o.short;
  }
  return out;
}

// ---------- 進入點 ----------

function intEnv(value, fallback, min) {
  if (value === undefined || value === '' || !/^\d+$/.test(String(value))) return fallback;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= min ? n : fallback;
}

export async function main(argv, deps) {
  // 所有輸出都經過遮罩：已知的金鑰（參數、環境變數、~/.env）一律只顯示前 3 碼與後 4 碼
  const secrets = new Set();
  const addSecret = (s) => { if (typeof s === 'string' && s.trim().length >= 8) secrets.add(s.trim()); };
  addSecret(deps.env && deps.env.FELO_API_KEY);
  argv.forEach((a, i) => {
    if (a === '--api-key') addSecret(argv[i + 1]);
    else if (typeof a === 'string' && a.startsWith('--api-key=')) addSecret(a.slice('--api-key='.length));
  });
  const redact = (s) => {
    let r = String(s);
    for (const k of secrets) r = r.split(k).join(maskKey(k));
    return r;
  };
  // API 內容可能來自第三方（推文、網頁、字幕）：印到終端機前移除控制字元（保留換行與 tab），
  // 避免 ESC 序列改寫剪貼簿、標題或蓋掉畫面
  const clean = (s) => redact(s).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
  const out = (s = '') => { deps.stdout.write(clean(s) + '\n'); };
  const err = (s = '') => { deps.stderr.write(clean(s) + '\n'); };

  try {
    const first = argv[0];
    if (first === undefined || first === '--help' || first === '-h' || first === 'help') { out(mainHelp()); return 0; }
    if (first === '--version' || first === '-v' || first === 'version') { out(VERSION); return 0; }
    if (typeof first === 'string' && first.startsWith('-')) {
      err('選項要放在指令後面，例如：felo-v2 doctor --api-key <金鑰>\n執行 felo-v2 --help 查看所有指令。');
      return 2;
    }

    let name = first;
    let rest = argv.slice(1);
    if (Object.hasOwn(GROUPS, first)) {
      const sub = rest[0];
      if (!sub || sub.startsWith('-')) {
        const wantsHelp = sub === '--help' || sub === '-h';
        (wantsHelp ? out : err)(groupHelp(first));
        return wantsHelp ? 0 : 2;
      }
      name = first + ' ' + sub;
      rest = rest.slice(1);
    }

    if (!Object.hasOwn(COMMANDS, name)) { err('未知的指令：' + name + '\n執行 felo-v2 --help 查看所有指令。'); return 2; }
    const spec = COMMANDS[name];

    let parsed;
    try {
      parsed = parseArgs({ args: rest, options: parseOptions(spec), allowPositionals: true, strict: true, tokens: true });
    } catch (e) {
      throw new UsageError(e.message + '\n執行 felo-v2 ' + name + ' --help 查看用法。');
    }
    const { values, positionals, tokens } = parsed;
    if (values.help) { out(commandHelp(name, spec)); return 0; }

    // --yes 是開關，不接受值：避免「--yes false」被誤當成同意
    tokens.forEach((tok, i) => {
      const next = tokens[i + 1];
      if (tok.kind === 'option' && tok.name === 'yes' && next && next.kind === 'positional' && BOOLISH.test(next.value)) {
        throw new UsageError('--yes 不接受值（收到：--yes ' + next.value + '）。同意扣點就只加 --yes；不同意就不要加。');
      }
    });
    if (spec.maxArgs !== undefined && positionals.length > spec.maxArgs) {
      throw new UsageError('參數太多：這個指令只接受 ' + spec.maxArgs + ' 個參數，多出來的是：' + positionals.slice(spec.maxArgs).join(' ')
        + '\n如果參數裡有空白或 & 符號，請用引號包起來。');
    }

    const now = deps.now || Date.now;
    // JSON.stringify 會跳脫 \x00-\x1f，但不會跳脫 DEL 與 C1（\x7f-\x9f）：補上 \u 跳脫，資料不會遺失
    const toJson = (d) => JSON.stringify(d, null, 2).replace(/[\x7f-\x9f]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
    const ctx = { values, positionals, deps, out, err, now, printJson: (d) => out(toJson(d)) };
    if (spec.needsKey !== false) {
      if (values['api-key'] !== undefined && !values['api-key'].trim()) {
        throw new UsageError('--api-key 是空的。為了避免改用其他帳戶的金鑰，這次不會送出請求。');
      }
      const keyInfo = await resolveApiKey({ flag: values['api-key'], env: deps.env, homedir: deps.homedir, readFile: deps.readFile });
      if (!keyInfo) throw new UsageError(MISSING_KEY);
      addSecret(keyInfo.key);
      if (/[\s\x00-\x1f\x7f]/.test(keyInfo.key)) {
        throw new UsageError('金鑰含有空白、換行或控制字元，請檢查設定（來源：' + keyInfo.source + '）。');
      }
      ctx.keyInfo = keyInfo;
      ctx.client = createClient({
        apiKey: keyInfo.key,
        fetchImpl: deps.fetch,
        limiter: deps.limiter,
        sleep: deps.sleep,
        now,
        onNotice: err,
        timeoutMs: intEnv(deps.env && deps.env.FELO_V2_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, 1000),
      });
    }
    const code = await spec.run(ctx);
    return typeof code === 'number' ? code : 0;
  } catch (e) {
    if (e instanceof UsageError) { err(e.message); return 2; }
    if (e instanceof CliFailure) { err(e.message); return 1; }
    if (e instanceof FeloError) { err(formatFeloError(e)); return 1; }
    err('未預期的錯誤：' + (e && e.stack ? e.stack : String(e)));
    return 1;
  }
}
