import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLimiter, limiterFromEnv } from '../src/queue.js';

async function tmp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'felo-v2-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'queue');
}

function clock() {
  let t = 1_000_000;
  const sleeps = [];
  return { now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; }, sleeps };
}

const alive = () => true;

test('有空位時立即取得，release 後釋放位置', async (t) => {
  const dir = await tmp(t);
  const c = clock();
  const L = createLimiter({ dir, maxConcurrent: 1, minIntervalMs: 0, pid: 1, now: c.now, sleep: c.sleep, isAlive: alive });
  const s = await L.acquire();
  assert.deepEqual((await readdir(dir)).filter((n) => n.startsWith('slot-')), ['slot-0']);
  await s.release();
  assert.deepEqual((await readdir(dir)).filter((n) => n.startsWith('slot-')), []);
  assert.equal(c.sleeps.length, 0);
});

test('超過同時上限時排隊等待並提示一次，有人釋放後取得', async (t) => {
  const dir = await tmp(t);
  const c = clock();
  const A = createLimiter({ dir, maxConcurrent: 1, minIntervalMs: 0, pid: 1, now: c.now, sleep: c.sleep, isAlive: alive });
  const a = await A.acquire();
  const notices = [];
  let n = 0;
  const B = createLimiter({
    dir, maxConcurrent: 1, minIntervalMs: 0, pid: 2, now: c.now, isAlive: alive,
    onWait: (m) => notices.push(m),
    sleep: async (ms) => { await c.sleep(ms); if (++n === 2) await a.release(); },
  });
  const b = await B.acquire();
  assert.equal(n, 2);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /排隊/);
  assert.match(notices[0], /FELO_V2_MAX_CONCURRENT/);
  await b.release();
});

test('不同行程之間，相鄰兩次請求至少間隔 minIntervalMs', async (t) => {
  const dir = await tmp(t);
  const c = clock();
  const A = createLimiter({ dir, maxConcurrent: 2, minIntervalMs: 1000, pid: 1, now: c.now, sleep: c.sleep, isAlive: alive });
  const B = createLimiter({ dir, maxConcurrent: 2, minIntervalMs: 1000, pid: 2, now: c.now, sleep: c.sleep, isAlive: alive });
  const s1 = await A.acquire();
  assert.equal(c.sleeps.length, 0);
  const s2 = await B.acquire();
  assert.equal(c.sleeps.reduce((x, y) => x + y, 0), 1000);
  await s1.release();
  await s2.release();
});

test('持有位置的行程已經不在時，回收那個位置', async (t) => {
  const dir = await tmp(t);
  const c = clock();
  await mkdir(join(dir, 'slot-0'), { recursive: true });
  await writeFile(join(dir, 'slot-0', 'owner.json'), JSON.stringify({ pid: 999999, at: c.now() }));
  const L = createLimiter({ dir, maxConcurrent: 1, minIntervalMs: 0, pid: 1, now: c.now, sleep: c.sleep, isAlive: (p) => p !== 999999 });
  const s = await L.acquire();
  assert.equal(c.sleeps.length, 0);
  assert.equal(JSON.parse(await readFile(join(dir, 'slot-0', 'owner.json'), 'utf8')).pid, 1);
  await s.release();
});

test('位置被佔用超過 staleMs 也視為過期而回收', async (t) => {
  const dir = await tmp(t);
  const c = clock();
  await mkdir(join(dir, 'slot-0'), { recursive: true });
  await writeFile(join(dir, 'slot-0', 'owner.json'), JSON.stringify({ pid: 5, at: c.now() - 60_001 }));
  const L = createLimiter({ dir, maxConcurrent: 1, minIntervalMs: 0, staleMs: 60_000, pid: 1, now: c.now, sleep: c.sleep, isAlive: alive });
  const s = await L.acquire();
  assert.equal(c.sleeps.length, 0);
  await s.release();
});

test('排隊超過 maxWaitMs 就放棄並說明原因', async (t) => {
  const dir = await tmp(t);
  const c = clock();
  const A = createLimiter({ dir, maxConcurrent: 1, minIntervalMs: 0, pid: 1, now: c.now, sleep: c.sleep, isAlive: alive });
  await A.acquire();
  const B = createLimiter({ dir, maxConcurrent: 1, minIntervalMs: 0, pid: 2, now: c.now, sleep: c.sleep, isAlive: alive, maxWaitMs: 5000, pollMs: 500 });
  await assert.rejects(B.acquire(), (e) => e.code === 'QUEUE_TIMEOUT' && /排隊/.test(e.message));
});

test('limiterFromEnv：預設同時 2 個、每次間隔 1000ms', () => {
  const l = limiterFromEnv({}, { dir: '/x' });
  assert.equal(l.maxConcurrent, 2);
  assert.equal(l.minIntervalMs, 1000);
});

test('limiterFromEnv：可以用環境變數調整', () => {
  const l = limiterFromEnv({ FELO_V2_MAX_CONCURRENT: '1', FELO_V2_MIN_INTERVAL_MS: '2500' }, { dir: '/x' });
  assert.equal(l.maxConcurrent, 1);
  assert.equal(l.minIntervalMs, 2500);
});

test('limiterFromEnv：不合法的數字改用預設值', () => {
  const l = limiterFromEnv({ FELO_V2_MAX_CONCURRENT: '0', FELO_V2_MIN_INTERVAL_MS: 'abc' }, { dir: '/x' });
  assert.equal(l.maxConcurrent, 2);
  assert.equal(l.minIntervalMs, 1000);
});

test('limiterFromEnv：FELO_V2_QUEUE=off 時不排隊', () => {
  assert.equal(limiterFromEnv({ FELO_V2_QUEUE: 'off' }, { dir: '/x' }), null);
});
