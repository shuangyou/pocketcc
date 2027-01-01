// 补齐 crates.io 预下载：按 Cargo.lock 列出缓存缺的 crate，并行 4 路下拉进 cargo cache
// 用法：node rust/fetch-missing-crates.mjs
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const CARGO_HOME = String(process.env.CARGO_HOME || join(homedir(), '.cargo'));
const CACHE = join(CARGO_HOME, 'registry', 'cache', 'index.crates.io-1949cf8c6b5b557f');
const lock = readFileSync(join(HERE, 'Cargo.lock'), 'utf8');
const entries = [...lock.matchAll(/name = "([^"]+)"\nversion = "([^"]+)"/g)].map((m) => [
  m[1],
  m[2],
]);
const have = new Set(readdirSync(CACHE));
const todo = [];
for (const [name, ver] of entries) {
  if (name === 'shell-host') continue;
  const file = `${name}-${ver}.crate`;
  if (!have.has(file)) todo.push({ name, ver, file });
}
console.log('missing crates:', todo.length, todo.map((t) => t.file).join(', '));

async function fetchOne(t) {
  const url = `https://static.crates.io/crates/${t.name}/${t.file}`;
  for (let tries = 1; tries <= 8; tries++) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length) throw new Error('empty');
      writeFileSync(join(CACHE, t.file), buf);
      console.log('ok %s (%d b)', t.file, buf.length);
      return;
    } catch (e) {
      console.log('retry %d %s: %s', tries, t.file, (e && e.message) || e);
      await new Promise((ok) => setTimeout(ok, 800 * tries));
    }
  }
  throw new Error('failed ' + t.file);
}

await Promise.all(todo.map((t) => fetchOne(t)));

// 简单并行：全部 missing 同时拉（crats.io 单连接慢，并行更快）
console.log('all missing crates fetched');
