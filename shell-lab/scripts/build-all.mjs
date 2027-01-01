// 一键重建 shell-lab 全部扩展复用产物（扩展源码更新后运行）
// 用法：node scripts/build-all.mjs
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
for (const script of ['build-pcc.mjs', 'build-web.mjs']) {
  console.log(`[build-all] -> ${script}`);
  execFileSync(process.execPath, [resolve(HERE, script)], {
    cwd: resolve(HERE, '..'),
    stdio: 'inherit',
    env: process.env,
  });
}
console.log('[build-all] done');
