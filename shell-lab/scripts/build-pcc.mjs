// 打包 extension 的协议层（core + 共享 features.entry + lab 入口）为沙箱可执行的 IIFE
// 用法：node scripts/build-pcc.mjs
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeBuildInfo } from './lib/build-info.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const rootPkg = JSON.parse(readFileSync(resolve(HERE, '..', '..', 'package.json'), 'utf8'));
// 通道与扩展 esbuild.config.mjs 同口径：dev / snapshot / release（默认 dev）
const channel = String(process.env.PCC_CHANNEL || 'dev').trim();
if (!['dev', 'snapshot', 'release'].includes(channel)) {
  console.error(`[build-pcc] PCC_CHANNEL 只认 dev / snapshot / release，收到「${channel}」`);
  process.exit(1);
}
const outfile = resolve(HERE, '..', 'build', 'pcc-sandbox.js');

await build({
  entryPoints: [resolve(HERE, '..', 'src', 'pcc-entry.js')],
  bundle: true,
  format: 'iife',
  target: ['chrome110'],
  outfile,
  define: {
    __PCC_VERSION__: JSON.stringify(rootPkg.version),
    __PCC_CHANNEL__: JSON.stringify(channel),
    __OSS_BASE__: '""',
    __DEVTOOLS__: 'false',
  },
  logLevel: 'info',
});
const info = await writeBuildInfo({ version: rootPkg.version, channel, artifact: 'pcc-sandbox' });
console.log(
  `[build-pcc] wrote ${outfile} (version=${rootPkg.version}, channel=${channel}, extHash=${info.extensionSrcHash.slice(0, 12)})`,
);
