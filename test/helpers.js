import { main } from '../src/cli.js';

export function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

export function ok(data) {
  return jsonResponse(200, { status: 200, code: 'OK', request_id: 'req_test', message: null, data });
}

export function apiError(status, code, message, headers = {}) {
  return jsonResponse(status, { status, code, message, request_id: 'req_err' }, headers);
}

// 假的 fetch：依 "METHOD /path" 找回應，並記錄每一次呼叫
export function fakeFetch(routes = {}) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(init.body) : undefined;
    const call = { method, url: u, path: u.pathname, headers: init.headers || {}, body, init };
    calls.push(call);
    const key = method + ' ' + u.pathname;
    const handler = routes[key];
    if (!handler) return apiError(404, 'NO_FAKE_ROUTE', 'no fake route for ' + key);
    return typeof handler === 'function' ? handler(call, calls) : handler.clone();
  };
  fn.calls = calls;
  return fn;
}

export async function run(argv, opts = {}) {
  const out = [];
  const err = [];
  let t = 1_765_000_000_000;
  const userSleep = opts.sleep;
  const deps = {
    now: () => t,
    env: opts.env ?? { FELO_API_KEY: 'fk-test-key-abcd1234' },
    fetch: opts.fetch ?? fakeFetch(),
    stdout: { write: (s) => { out.push(String(s)); return true; } },
    stderr: { write: (s) => { err.push(String(s)); return true; } },
    homedir: opts.homedir ?? '/nonexistent-home',
    readFile: opts.readFile ?? (async () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; }),
    isTTY: opts.isTTY ?? false,
    confirm: opts.confirm ?? (async () => false),
    sleep: async (ms) => { t += ms; if (userSleep) await userSleep(ms); },
    limiter: opts.limiter,
  };
  const code = await main(argv, deps);
  return { code, stdout: out.join(''), stderr: err.join('') };
}
