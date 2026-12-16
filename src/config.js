import { join } from 'node:path';

// 依序：--api-key → 環境變數 FELO_API_KEY → ~/.env 裡的 FELO_API_KEY
export async function resolveApiKey({ flag, env = {}, homedir, readFile } = {}) {
  if (flag && flag.trim()) return { key: flag.trim(), source: '--api-key' };
  if (env.FELO_API_KEY && env.FELO_API_KEY.trim()) return { key: env.FELO_API_KEY.trim(), source: 'FELO_API_KEY' };
  if (homedir && readFile) {
    try {
      const value = parseDotenvValue(await readFile(join(homedir, '.env')), 'FELO_API_KEY');
      if (value) return { key: value, source: '~/.env' };
    } catch {
      // 沒有 ~/.env 或讀不到：當作沒設定
    }
  }
  return null;
}

export function parseDotenvValue(text, name) {
  let found;
  const re = new RegExp('^\\s*(?:export\\s+)?' + name + '\\s*=\\s*(.*)$');
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(re);
    if (!m) continue;
    let v = m[1].trim();
    const q = v[0];
    if ((q === '"' || q === "'") && v.lastIndexOf(q) > 0) {
      v = v.slice(1, v.lastIndexOf(q));
    } else if (q === '"' || q === "'") {
      v = v.slice(1).trim(); // 少了右引號：去掉左引號
    } else {
      v = v.replace(/\s+#.*$/, '').trim();
    }
    if (v) found = v;
  }
  return found;
}

export function maskKey(key) {
  if (!key || key.length < 12) return '…';
  return key.slice(0, 3) + '…' + key.slice(-4);
}
