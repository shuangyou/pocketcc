// 打包 Rust 管理端 + shell-host + 运行时复用产物（Linux/Windows CI 共用）
// 检查管理页所需的 esbuild 产物是否存在（panel.js / panel-bridge-host.js 等），再拷贝到 dist/<name>/
// 用法：node shell-lab/scripts/pack-rust.mjs --name shell-host-linux-x64 [--check-only]
import { cpSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SHELL = resolve(HERE, '..');
const REPO = resolve(SHELL, '..');
const argv = process.argv.slice(2);
const opt = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--') && i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
    opt[a] = argv[++i];
  } else if (a.startsWith('--')) {
    opt[a] = true;
  }
}
const exeSuffix = process.platform === 'win32' ? '.exe' : '';
const defaultName = `shell-host-${process.platform === 'win32' ? 'windows' : 'linux'}-x64`;
const name = String(opt['--name'] || defaultName).replace(/[^A-Za-z0-9._-]/g, '_');
const outDir = resolve(REPO, 'dist', name);

// 注意：Rust 管理端包含 include_bytes! 内嵌页面；以下 esbuild 产物缺失会导致 cargo 编译失败
const required = [
  ['shell-lab/build/web/panel.js', '功能配置面板 bundle（management/panel）'],
  ['shell-lab/build/web/panel-bridge-host.js', '功能配置面板 bridge-host bundle'],
  ['shell-lab/build/web/popup.js', '账号管理页 popup bundle'],
  ['shell-lab/build/web/chrome-shim.js', '账号管理页 chrome-shim bundle'],
  ['shell-lab/build/web/accounts.html', '账号管理页 HTML'],
  ['shell-lab/web/cockpit/index.html', 'cockpit 首页源码'],
  ['shell-lab/web/cockpit/overview.js', 'cockpit 首页脚本源码'],
  ['shell-lab/web/panel/index.html', '功能配置页面壳源码'],
  ['shell-lab/build/pcc-sandbox.js', '协议/功能 bundle'],
  ['shell-lab/rust/build/deno-boot.js', 'Rust 沙箱启动 bundle'],
];
const missing = required.filter(([rel]) => !existsSync(join(REPO, rel)));
if (missing.length) {
  console.error(
    '[pack-rust] 缺少构建产物，请先运行 node shell-lab/rust/build-boot.mjs && node shell-lab/scripts/build-all.mjs：',
  );
  for (const [rel, label] of missing) console.error(`  - ${rel} (${label})`);
  process.exit(1);
}
const bins = [
  join(SHELL, 'rust', 'target', 'release', `shell-host${exeSuffix}`),
  join(SHELL, 'rust', 'target', 'release', `pocketcc-cockpit${exeSuffix}`),
];
if (opt['--check-only']) {
  console.log('[pack-rust] required web assets OK:');
  for (const [rel, label] of required)
    console.log(`  ${rel}  ${statSync(join(REPO, rel)).size}b  # ${label}`);
  process.exit(0);
}
const missingBins = bins.filter((p) => !existsSync(p));
if (missingBins.length) {
  console.error('[pack-rust] 缺少 Rust release 二进制（先 cargo build --release --bins）：');
  for (const p of missingBins) console.error('  - ' + p);
  process.exit(1);
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(join(outDir, 'build', 'web'), { recursive: true });
mkdirSync(join(outDir, 'rust', 'build'), { recursive: true });
for (const bin of bins) cpSync(bin, join(outDir, bin.split(/[\\/]/).pop()));
cpSync(join(SHELL, 'rust', 'build', 'deno-boot.js'), join(outDir, 'rust', 'build', 'deno-boot.js'));
// 兼容旧布局：同时保留 build/deno-boot.js
cpSync(join(SHELL, 'rust', 'build', 'deno-boot.js'), join(outDir, 'build', 'deno-boot.js'));
cpSync(join(SHELL, 'build', 'pcc-sandbox.js'), join(outDir, 'build', 'pcc-sandbox.js'));
cpSync(join(SHELL, 'build', 'web'), join(outDir, 'build', 'web'), { recursive: true });
const buildInfo = join(SHELL, 'build', 'build-info.json');
if (existsSync(buildInfo)) cpSync(buildInfo, join(outDir, 'build', 'build-info.json'));
console.log(
  `[pack-rust] wrote ${outDir} (${name}): shell-host${exeSuffix}, pocketcc-cockpit${exeSuffix}, build/{deno-boot.js,pcc-sandbox.js,web/,build-info.json}`,
);
