// Felo /v2 API 用戶端。刻意只允許 /v2/ 路徑：/v2 扣 Felo Pro 點數，
// /api/v1 與 /v1/beta 扣平台餘額（platform balance），本工具絕不呼叫。

export const BASE_URL = 'https://openapi.felo.ai';
export const MAX_RETRIES_ON_429 = 3;
export const DEFAULT_RETRY_AFTER_SEC = 5;
export const MAX_AUTO_WAIT_SEC = 120;
export const DEFAULT_TIMEOUT_MS = 180_000;

const BASE_ORIGIN = new URL(BASE_URL).origin;

export class FeloError extends Error {
  constructor(message, { status, httpStatus, code, requestId, retryAfter, hint } = {}) {
    super(message);
    this.name = 'FeloError';
    this.status = status;
    this.httpStatus = httpStatus;
    this.code = code;
    this.requestId = requestId;
    this.retryAfter = retryAfter;
    this.hint = hint;
  }
}

const TIMEOUT_HINT = '如果這是會扣點的操作（ppt create、ppt export、x），請求可能已被 Felo 受理，'
  + '請先用查詢指令確認（例如 ppt result；ppt export 會先查狀態），不要直接重送。'
  + '可用環境變數 FELO_V2_TIMEOUT_MS 調整等待上限。';

function notAllowed(path) {
  return new FeloError('只允許呼叫 /v2/ 路徑（Felo Pro 點數），已拒絕：' + path, {
    code: 'PATH_NOT_ALLOWED',
    hint: '本工具刻意不呼叫 /api/v1 或 /v1/beta，避免扣到平台餘額。',
  });
}

// 先檢查原始字串，再檢查 URL 正規化之後的結果，兩邊都要一致才放行
export function assertV2Path(path) {
  const bad = typeof path !== 'string'
    || !path.startsWith('/v2/')
    || /[\\?#]/.test(path)
    || /%2e|%5c/i.test(path)
    || path.split('/').some((seg) => seg === '.' || seg === '..');
  if (bad) throw notAllowed(path);
}

function buildUrl(path, query) {
  assertV2Path(path);
  const url = new URL(BASE_URL + path);
  if (url.origin !== BASE_ORIGIN || url.pathname !== path) throw notAllowed(path);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
  }
  return url;
}

export function hintFor(status, code, retryAfter) {
  if (status === 401) return '金鑰無效、格式錯誤或已撤銷。可執行 felo-v2 doctor 檢查目前用的是哪一把金鑰。';
  if (status === 402) return '你的 Felo Pro 點數不足（/v2 API 扣的是 Pro 點數，不是平台餘額 platform balance）。X 搜尋另外要求帳戶至少有 10 點。';
  if (status === 403 && code === 'X_SEARCH_PRO_REQUIRED') return 'X API 需要有效的 Felo PRO 訂閱；只儲值點數無法開通。';
  if (status === 403) return '沒有權限存取這個資源（例如不是你帳號擁有的 PPT）。';
  if (status === 404) return '找不到資源，請確認 ID 是否正確、是否屬於你的帳號。';
  if (status === 429) return retryAfter !== undefined ? '請求太頻繁，請在 ' + retryAfter + ' 秒後再試。' : '請求太頻繁，請稍後再試。';
  if (status === 400) return '參數有誤，請檢查輸入內容。';
  if (status >= 500) return 'Felo 服務端暫時出錯，可以稍後重試；一直失敗的話，帶著 request_id 聯絡 support@felo.ai。';
  return undefined;
}

// Retry-After 可以是秒數，也可以是 HTTP 日期（RFC 9110）
function parseRetryAfter(value, nowMs) {
  if (value == null) return undefined;
  const v = String(value).trim();
  if (/^\d+$/.test(v)) {
    const n = Number(v);
    return Number.isSafeInteger(n) ? n : undefined;
  }
  const at = Date.parse(v);
  if (!Number.isFinite(at)) return undefined;
  return Math.max(0, Math.ceil((at - nowMs) / 1000));
}

function describe(e) {
  if (!e) return '未知錯誤';
  const cause = e.cause && e.cause.message ? '（' + e.cause.message + '）' : '';
  return (e.message || String(e)) + cause;
}

const NO_LIMIT = { acquire: async () => ({ release: async () => {} }) };
const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createClient({
  apiKey,
  fetchImpl = globalThis.fetch,
  limiter = NO_LIMIT,
  sleep = realSleep,
  onNotice = () => {},
  now = Date.now,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const queue = limiter || NO_LIMIT;

  // 每次送出前先排隊取得名額；只有真正的 HTTP 429 才依 Retry-After 等待後重試
  async function request(method, path, { query, body, retry429 = true } = {}) {
    const url = buildUrl(path, query);
    if (typeof apiKey !== 'string' || !apiKey || /[\s\x00-\x1f\x7f]/.test(apiKey)) {
      throw new FeloError('金鑰是空的，或含有空白、換行等不合法字元。', { code: 'INVALID_API_KEY_FORMAT' });
    }
    for (let attempt = 0; ; attempt++) {
      const slot = await queue.acquire();
      let result;
      let error;
      try {
        result = await send(method, url, body);
      } catch (e) {
        error = e;
      }
      try {
        await slot.release();
      } catch (e) {
        onNotice('警告：釋放排隊名額失敗（' + describe(e) + '），不影響這次的結果。');
      }
      if (!error) return result;
      const canRetry = retry429 && error instanceof FeloError && error.httpStatus === 429 && attempt < MAX_RETRIES_ON_429;
      if (!canRetry) throw error;
      const waitSec = error.retryAfter ?? DEFAULT_RETRY_AFTER_SEC;
      if (waitSec > MAX_AUTO_WAIT_SEC) throw error;
      onNotice('Felo 回報請求太頻繁（429），' + waitSec + ' 秒後自動重試（第 ' + (attempt + 1) + '/' + MAX_RETRIES_ON_429 + ' 次）…');
      await sleep(waitSec * 1000);
    }
  }

  async function send(method, url, body) {
    const headers = { Authorization: 'Bearer ' + apiKey, Accept: 'application/json' };
    // redirect: 'error'：不跟隨重新導向，避免被導到 /api/v1 或其他主機
    const init = { method, headers, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    const isTimeout = (e) => e && (e.name === 'TimeoutError' || (e.name === 'AbortError' && init.signal.aborted));
    const timeoutError = () => new FeloError('等待 Felo 回應超過 ' + Math.round(timeoutMs / 1000) + ' 秒，已停止等待。', { code: 'TIMEOUT', hint: TIMEOUT_HINT });

    let res;
    let text;
    try {
      res = await fetchImpl(url.toString(), init);
      text = await res.text();
    } catch (e) {
      if (isTimeout(e)) throw timeoutError();
      throw new FeloError('無法連線到 Felo：' + describe(e), {
        code: 'NETWORK_ERROR',
        hint: '請檢查網路連線後重試。本工具不會跟隨重新導向（redirect），若伺服器要求轉址也會出現這個錯誤。',
      });
    }

    let json;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
    const retryAfter = parseRetryAfter(res.headers.get('retry-after'), now());

    if (!json || typeof json !== 'object') {
      throw new FeloError('Felo 回傳了無法解析的內容（HTTP ' + res.status + '）', {
        status: res.status, httpStatus: res.status, code: 'INVALID_RESPONSE', retryAfter, hint: hintFor(res.status, undefined, retryAfter),
      });
    }

    const bodyStatus = json.status;
    const codeOk = json.code === undefined || String(json.code).toUpperCase() === 'OK';
    if (res.ok && (bodyStatus === 200 || bodyStatus === 'ok') && codeOk) {
      if (json.data === undefined || json.data === null) {
        throw new FeloError('Felo 回應成功，但沒有附上資料（data）。', {
          status: res.status, httpStatus: res.status, code: 'INVALID_RESPONSE', requestId: json.request_id,
          hint: '如果這是會扣點的操作，請求可能已被受理，請先確認再決定是否重送。',
        });
      }
      return json.data;
    }

    const status = typeof bodyStatus === 'number' && bodyStatus >= 400 ? bodyStatus : (res.ok ? undefined : res.status);
    const code = json.code ?? (json.error && json.error.code) ?? 'UNKNOWN_ERROR';
    const message = json.message || (json.error && (json.error.summary || json.error.detail)) || ('HTTP ' + res.status);
    throw new FeloError(String(message), {
      status, httpStatus: res.status, code: String(code), requestId: json.request_id, retryAfter,
      hint: hintFor(status, String(code), retryAfter),
    });
  }

  return { request };
}
