// 从 extension/src 打包浏览器端复用页面（原则：扩展 UI 原文件复用，不在 shell-lab fork）
// 用法：node scripts/build-web.mjs
// 产物 build/web/：
//   accounts.html  <- extension/src/popup.html（仅注入 chrome-shim.js 引用）
//   popup.js       <- extension/src/popup.js 原文件打包
//   chrome-shim.js <- web/adapters/chrome-shim.js 打包（定义 __PCC_VERSION__/__PCC_CHANNEL__）
import { build } from 'esbuild';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeBuildInfo } from './lib/build-info.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const REPO = resolve(ROOT, '..');
const OUT = resolve(ROOT, 'build', 'web');
const rootPkg = JSON.parse(readFileSync(resolve(REPO, 'package.json'), 'utf8'));
const channel = String(process.env.PCC_CHANNEL || 'dev').trim();
if (!['dev', 'snapshot', 'release'].includes(channel)) {
  console.error(`[build-web] PCC_CHANNEL 只认 dev / snapshot / release，收到「${channel}」`);
  process.exit(1);
}

mkdirSync(OUT, { recursive: true });
const common = {
  bundle: true,
  format: 'iife',
  target: ['chrome110'],
  logLevel: 'info',
  define: {
    __PCC_VERSION__: JSON.stringify(rootPkg.version),
    __PCC_CHANNEL__: JSON.stringify(channel),
    __OSS_BASE__: '""',
    __DEVTOOLS__: 'false',
  },
};

// 面板复用扩展 core/ui 时只替换 3 个平台适配模块（reactor / game-api / scene-watcher）
const adapter = (name) => resolve(ROOT, 'web', 'adapters', name);
const aliasRules = [
  [resolve(REPO, 'extension/src/core/reactor.js'), adapter('remote-reactor.js')],
  [resolve(REPO, 'extension/src/core/game-api.js'), adapter('panel-game-api.js')],
  [resolve(REPO, 'extension/src/core/scene-watcher.js'), adapter('panel-scene-watcher.js')],
];
const panelAliasPlugin = {
  name: 'pcc-panel-adapters',
  setup(b) {
    b.onResolve({ filter: /.*/ }, (args) => {
      if (!args.path || !args.path.startsWith('.')) return null;
      const p = resolve(args.resolveDir || ROOT, args.path);
      for (const [from, to] of aliasRules) {
        if (p === from) return { path: to };
      }
      return null;
    });
  },
};

await Promise.all([
  build({
    ...common,
    entryPoints: [resolve(REPO, 'extension', 'src', 'popup.js')],
    outfile: resolve(OUT, 'popup.js'),
  }),
  build({
    ...common,
    entryPoints: [resolve(ROOT, 'web', 'adapters', 'chrome-shim.js')],
    outfile: resolve(OUT, 'chrome-shim.js'),
  }),
  build({
    ...common,
    entryPoints: [resolve(ROOT, 'web', 'adapters', 'panel-entry.js')],
    outfile: resolve(OUT, 'panel.js'),
    plugins: [panelAliasPlugin],
  }),
  build({
    ...common,
    entryPoints: [resolve(ROOT, 'web', 'adapters', 'bridge-host.js')],
    outfile: resolve(OUT, 'panel-bridge-host.js'),
  }),
]);

// popup.html 原样复用，仅在 popup.js 之前插入 chrome-shim.js（构建产物注入，不修改源文件）
const srcHtml = readFileSync(resolve(REPO, 'extension', 'src', 'popup.html'), 'utf8');
const SHIM_TAG = '<script src="chrome-shim.js"></script>';
let outHtml = srcHtml;
if (!outHtml.includes('chrome-shim.js')) {
  const anchor = '<script src="popup.js"></script>';
  if (!outHtml.includes(anchor)) {
    console.error(
      '[build-web] popup.html 中未找到 <script src="popup.js"></script>，无法注入 shim',
    );
    process.exit(1);
  }
  outHtml = outHtml.replace(anchor, `${SHIM_TAG}\n    ${anchor}`);
}
writeFileSync(resolve(OUT, 'accounts.html'), outHtml, 'utf8');
const info = await writeBuildInfo({ version: rootPkg.version, channel, artifact: 'web' });
console.log(
  `[build-web] wrote build/web/{accounts.html,popup.js,chrome-shim.js,panel.js,panel-bridge-host.js} (version=${rootPkg.version}, channel=${channel}, extHash=${info.extensionSrcHash.slice(0, 12)})`,
);
