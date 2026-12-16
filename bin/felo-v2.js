#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { main } from '../src/cli.js';
import { limiterFromEnv } from '../src/queue.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const limiter = limiterFromEnv(process.env, {
  dir: join(homedir(), '.cache', 'felo-v2', 'queue'),
  sleep,
  onWait: (message) => process.stderr.write(message + '\n'),
});

// 緊急結束時（Ctrl-C、終止訊號、輸出管線被關閉）先清掉自己持有的排隊名額
function bail(code, message) {
  if (limiter) limiter.releaseAllSync();
  if (message) { try { process.stderr.write(message); } catch { /* stderr 也可能已關閉 */ } }
  process.exit(code);
}
process.on('SIGINT', () => bail(130, '\n已中斷。\n'));
process.on('SIGTERM', () => bail(143));
for (const stream of [process.stdout, process.stderr]) {
  // 例如 felo-v2 youtube … | head：下游提早關閉管線是正常情況，安靜結束
  stream.on('error', (e) => { if (e && e.code === 'EPIPE') bail(0); else throw e; });
}

// 互動確認：Ctrl-C、Ctrl-D（EOF）或任何錯誤都當作「不同意」
async function confirm(message) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const closed = new Promise((resolve) => rl.once('close', () => resolve(null)));
  rl.once('SIGINT', () => rl.close());
  try {
    const question = rl.question(message + ' [y/N] ');
    question.catch(() => {});
    const answer = await Promise.race([question, closed]);
    return typeof answer === 'string' && /^y(es)?$/i.test(answer.trim());
  } catch {
    return false;
  } finally {
    rl.close();
  }
}

process.exitCode = await main(process.argv.slice(2), {
  env: process.env,
  fetch: globalThis.fetch,
  stdout: process.stdout,
  stderr: process.stderr,
  homedir: homedir(),
  readFile: (p) => readFile(p, 'utf8'),
  isTTY: Boolean(process.stdin.isTTY && process.stderr.isTTY),
  confirm,
  sleep,
  now: Date.now,
  limiter,
});
