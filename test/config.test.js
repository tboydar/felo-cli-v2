import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { resolveApiKey, maskKey } from '../src/config.js';

const noFile = async () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; };

test('--api-key 優先', async () => {
  const r = await resolveApiKey({ flag: 'from-flag', env: { FELO_API_KEY: 'from-env' }, homedir: '/h', readFile: noFile });
  assert.deepEqual(r, { key: 'from-flag', source: '--api-key' });
});

test('其次是環境變數 FELO_API_KEY', async () => {
  const r = await resolveApiKey({ env: { FELO_API_KEY: 'from-env' }, homedir: '/h', readFile: noFile });
  assert.deepEqual(r, { key: 'from-env', source: 'FELO_API_KEY' });
});

test('最後讀 ~/.env 的 FELO_API_KEY（支援 export 與引號）', async () => {
  const files = { [join('/h', '.env')]: 'OTHER=1\n# comment\nexport FELO_API_KEY="fk-from-dotenv"\nX=2\n' };
  const readFile = async (p) => { if (p in files) return files[p]; return noFile(); };
  const r = await resolveApiKey({ env: {}, homedir: '/h', readFile });
  assert.deepEqual(r, { key: 'fk-from-dotenv', source: '~/.env' });
});

test('都沒有時回傳 null', async () => {
  assert.equal(await resolveApiKey({ env: {}, homedir: '/h', readFile: noFile }), null);
});

test('maskKey 只露出前 3 碼與後 4 碼', () => {
  assert.equal(maskKey('fk-abcdefghijkl1234'), 'fk-…1234');
  assert.equal(maskKey('short'), '…');
});
