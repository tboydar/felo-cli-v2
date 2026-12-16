// 跨行程的排隊機制：同一台電腦上所有 felo-v2 共用一個佇列資料夾。
// - slot-0、slot-1 … 代表同時可執行的名額，用 mkdir 搶（作業系統保證原子性）
// - 每個名額寫入 owner.json（pid、時間、隨機 token）；釋放時核對 token，只刪自己的鎖
// - 行程不在了或放太久視為過期：先用 rename 原子地搬走，再確認搬走的確實是那把舊鎖
// - last-start 記錄上一次送出請求的時間，用 gate 鎖保護，用來拉開請求間隔
import { mkdir, rm, readFile, writeFile, stat, lstat, rename } from 'node:fs/promises';
import { readFileSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { FeloError } from './client.js';

export const DEFAULTS = {
  maxConcurrent: 2,
  minIntervalMs: 1000,
  staleMs: 10 * 60 * 1000,
  maxWaitMs: 10 * 60 * 1000,
  pollMs: 500,
};
const UNINITIALIZED_STALE_MS = 30_000; // 建了資料夾卻沒寫 owner.json（行程中途掛掉）
const GATE_STALE_MS = 30_000;

function defaultIsAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createLimiter({
  dir,
  maxConcurrent = DEFAULTS.maxConcurrent,
  minIntervalMs = DEFAULTS.minIntervalMs,
  staleMs = DEFAULTS.staleMs,
  maxWaitMs = DEFAULTS.maxWaitMs,
  pollMs = DEFAULTS.pollMs,
  pid = process.pid,
  now = Date.now,
  sleep = realSleep,
  isAlive = defaultIsAlive,
  onWait = () => {},
} = {}) {
  const held = new Map(); // slot 路徑 → token

  const unsafe = (msg) => new FeloError(msg, {
    code: 'QUEUE_UNSAFE',
    hint: '為了安全，排隊資料夾必須是目前使用者擁有的一般資料夾。可刪除後重試，或設定 FELO_V2_QUEUE=off 關閉排隊。',
  });
  const timeout = () => new FeloError('排隊等待超過 ' + Math.round(maxWaitMs / 1000) + ' 秒，仍然沒有空位，已放棄。', {
    code: 'QUEUE_TIMEOUT',
    hint: '可能有其他 felo-v2 正在長時間執行。若確定沒有，可刪除佇列資料夾 ' + dir + ' 後重試。',
  });

  async function ensureDir() {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const st = await lstat(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) throw unsafe('排隊資料夾不是一般資料夾：' + dir);
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw unsafe('排隊資料夾不屬於目前使用者：' + dir);
  }

  async function ageByMtime(path) {
    try { return now() - (await stat(path)).mtimeMs; } catch { return 0; }
  }

  async function readOwner(slot) {
    try { return JSON.parse(await readFile(join(slot, 'owner.json'), 'utf8')); } catch { return null; }
  }

  async function isStale(owner, slot) {
    if (owner) return now() - owner.at > staleMs || !isAlive(owner.pid);
    return (await ageByMtime(slot)) > Math.min(staleMs, UNINITIALIZED_STALE_MS);
  }

  const sameOwner = (a, b) => (!a && !b) || (a && b && a.token === b.token && a.pid === b.pid && a.at === b.at);

  async function reclaim(slot, staleOwner) {
    const tomb = join(dir, 'tomb-' + randomUUID());
    try { await rename(slot, tomb); } catch (e) { if (e && e.code === 'ENOENT') return; throw e; }
    if (!sameOwner(await readOwner(tomb), staleOwner)) {
      // 搬走的是別人剛建立的新鎖：放回去
      try { await rename(tomb, slot); return; } catch { /* 已經有人重建，只能丟棄 */ }
    }
    await rm(tomb, { recursive: true, force: true });
  }

  async function tryTake(index) {
    const slot = join(dir, 'slot-' + index);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await mkdir(slot);
      } catch (e) {
        if (!e || e.code !== 'EEXIST' || attempt > 0) {
          if (e && e.code === 'EEXIST') return null;
          throw e;
        }
        const owner = await readOwner(slot);
        if (!(await isStale(owner, slot))) return null;
        await reclaim(slot, owner);
        continue;
      }
      const token = randomUUID();
      try {
        await writeFile(join(slot, 'owner.json'), JSON.stringify({ pid, at: now(), token }));
      } catch (e) {
        await rm(slot, { recursive: true, force: true });
        throw e;
      }
      held.set(slot, token);
      return { slot, token };
    }
    return null;
  }

  async function releaseSlot(slot, token) {
    held.delete(slot);
    const owner = await readOwner(slot);
    if (owner && owner.token === token) await rm(slot, { recursive: true, force: true });
  }

  async function spaceOut(deadline) {
    if (!minIntervalMs) return;
    const gate = join(dir, 'gate');
    for (;;) {
      try { await mkdir(gate); break; } catch (e) {
        if (!e || e.code !== 'EEXIST') throw e;
        if ((await ageByMtime(gate)) > GATE_STALE_MS) { await rm(gate, { recursive: true, force: true }); continue; }
        if (now() >= deadline) throw timeout();
        await sleep(50);
      }
    }
    try {
      const file = join(dir, 'last-start');
      const last = Number(await readFile(file, 'utf8').catch(() => '0')) || 0;
      const wait = last + minIntervalMs - now();
      if (wait > 0) await sleep(wait);
      await writeFile(file, String(now()));
    } finally {
      await rm(gate, { recursive: true, force: true });
    }
  }

  async function acquire() {
    await ensureDir();
    const deadline = now() + maxWaitMs;
    let notified = false;
    for (;;) {
      for (let i = 0; i < maxConcurrent; i++) {
        const got = await tryTake(i);
        if (!got) continue;
        try {
          await spaceOut(deadline);
        } catch (e) {
          await releaseSlot(got.slot, got.token);
          throw e;
        }
        return { release: () => releaseSlot(got.slot, got.token) };
      }
      if (now() >= deadline) throw timeout();
      if (!notified) {
        onWait('排隊中：已經有 ' + maxConcurrent + ' 個 felo-v2 請求在執行，等待空位…（同時上限可用 FELO_V2_MAX_CONCURRENT 調整）');
        notified = true;
      }
      await sleep(pollMs);
    }
  }

  // 給 Ctrl-C / EPIPE 等緊急結束時用：同步清掉自己持有的名額
  function releaseAllSync() {
    for (const [slot, token] of held) {
      try {
        const owner = JSON.parse(readFileSync(join(slot, 'owner.json'), 'utf8'));
        if (owner.token === token) rmSync(slot, { recursive: true, force: true });
      } catch { /* 已經不在了 */ }
    }
    held.clear();
  }

  return { acquire, releaseAllSync, dir, maxConcurrent, minIntervalMs };
}

function intFromEnv(value, fallback, min) {
  if (value === undefined || value === '') return fallback;
  if (!/^\d+$/.test(String(value))) return fallback;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= min ? n : fallback;
}

// 從環境變數建立排隊設定；FELO_V2_QUEUE=off 時回傳 null（不排隊）
export function limiterFromEnv(env = {}, options = {}) {
  if (String(env.FELO_V2_QUEUE || '').toLowerCase() === 'off') return null;
  return createLimiter({
    ...options,
    maxConcurrent: intFromEnv(env.FELO_V2_MAX_CONCURRENT, DEFAULTS.maxConcurrent, 1),
    minIntervalMs: intFromEnv(env.FELO_V2_MIN_INTERVAL_MS, DEFAULTS.minIntervalMs, 0),
  });
}

export { intFromEnv };
