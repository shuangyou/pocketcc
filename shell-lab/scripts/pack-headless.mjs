// 发布 headless 协议/功能 bundle（pcc-sandbox.js）的更新包：产物 headless.json + pocketcc-headless-<ver>.js
// 签名对象/格式与扩展 update.js 完全一致：`${ver}\n${sha256}` 的 UTF-8 字节，ECDSA P-256 + SHA-256，IEEE P1363（r||s）base64。
// 用法：node scripts/pack-headless.mjs [--version 1.2.3] [--notes "..."] [--sign-key <pem>] [--out <dir>]
import { createHash, sign } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const REPO = resolve(ROOT, '..');
const argv = process.argv.slice(2);
const opt = {};
for (let i = 0; i < argv.length; i++) {
  if (argv[i].startsWith('--') && i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
    opt[argv[i]] = argv[++i];
  }
}
const rootPkg = JSON.parse(readFileSync(resolve(REPO, 'package.json'), 'utf8'));
const version = String(opt['--version'] || rootPkg.version || '0.0.0');
const notes = String(opt['--notes'] || '');
const bundleIn = resolve(ROOT, 'build', 'pcc-sandbox.js');
if (!existsSync(bundleIn)) {
  console.error('[pack-headless] 缺少 build/pcc-sandbox.js，先运行 node scripts/build-pcc.mjs');
  process.exit(1);
}
const keyFile = resolve(opt['--sign-key'] || resolve(REPO, '.update-sign-key.pem'));
if (!existsSync(keyFile)) {
  console.error('[pack-headless] 找不到签名私钥:', keyFile);
  process.exit(1);
}
const outDir = resolve(opt['--out'] || join(ROOT, 'build', 'headless-update'));
mkdirSync(outDir, { recursive: true });
const file = `pocketcc-headless-${version}.js`;
const outBundle = join(outDir, file);
copyFileSync(bundleIn, outBundle);
const bytes = readFileSync(outBundle);
const sha256 = createHash('sha256').update(bytes).digest('hex');
const pem = readFileSync(keyFile, 'utf8');
const sig = sign('sha256', Buffer.from(`${version}\n${sha256}`, 'utf8'), {
  key: pem,
  dsaEncoding: 'ieee-p1363',
}).toString('base64');
const manifest = {
  latest: version,
  file,
  sha256,
  sig,
  sigAlg: 'ecdsa-p256-sha256',
  size: bytes.length,
  notes,
  versions: [{ ver: version, file, notes, sha256, sig }],
};
writeFileSync(join(outDir, 'headless.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(
  `[pack-headless] wrote ${join(outDir, 'headless.json')} + ${file} (sha256=${sha256.slice(0, 12)}…)`,
);
