// 下载 crates.io 的大 v8 crate：16 路 Range 分片并行拉取后拼接（cargo 直连很慢且会卡）
// 用法：node rust/fetch-v8-parts.mjs [--force]
import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const TEMP = String(process.env.TEMP || process.env.TMP || '.');
const PARTS_DIR = join(TEMP, 'v8parts');
const CARGO_HOME = String(process.env.CARGO_HOME || join(homedir(), '.cargo'));
const CACHE = join(CARGO_HOME, 'registry', 'cache', 'index.crates.io-1949cf8c6b5b557f');
const URL = 'https://static.crates.io/crates/v8/v8-158.1.0.crate';
const TOTAL = 37807635;
const PARTS = 16;
const PART = Math.ceil(TOTAL / PARTS);
const FINAL = join(CACHE, 'v8-158.1.0.crate');
const force = process.argv.includes('--force');

function partNeed(i) {
  return i === PARTS - 1 ? TOTAL - i * PART : PART;
}
function partHave(i) {
  const f = join(PARTS_DIR, 'p' + i);
  if (!existsSync(f)) return 0;
  return readFileSync(f).length;
}

async function fetchPart(i) {
  const start = i * PART;
  const need = partNeed(i);
  const end = start + need - 1;
  const chunks = [];
  let got = 0;
  let tries = 0;
  while (got < need && tries < 12) {
    tries++;
    const s = start + got;
    try {
      const res = await fetch(URL, { headers: { range: `bytes=${s}-${end}` } });
      if (res.status !== 206 && res.status !== 200) throw new Error('HTTP ' + res.status);
      const buf = Buffer.from(await res.arrayBuffer());
      const take = buf.length;
      if (!take) throw new Error('empty body');
      chunks.push(buf);
      got += take;
      console.log('part %d: +%d -> %d/%d', i, take, got, need);
    } catch (e) {
      console.log('part %d retry %d: %s', i, tries, (e && e.message) || e);
    }
  }
  if (got < need) throw new Error(`part ${i} incomplete ${got}/${need}`);
  writeFileSync(join(PARTS_DIR, 'p' + i), Buffer.concat(chunks));
  console.log('part %d done', i);
}

const todo = [];
for (let i = 0; i < PARTS; i++) {
  if (!force && partHave(i) === partNeed(i)) continue;
  todo.push(i);
}
console.log('todo parts:', todo);
await Promise.all(todo.map((i) => fetchPart(i)));

const all = [];
for (let i = 0; i < PARTS; i++) all.push(readFileSync(join(PARTS_DIR, 'p' + i)));
const whole = Buffer.concat(all);
if (whole.length !== TOTAL) throw new Error(`size mismatch ${whole.length} !== ${TOTAL}`);
writeFileSync(FINAL, whole);
console.log('v8 crate written %d bytes -> %s', whole.length, FINAL);
