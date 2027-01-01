// Rust 宿主 headless bundle 更新链路自测：生成临时密钥对/清单/HTTP 服务，跑两次 shell-host
// 用法：node rust/updater-selftest.mjs
import { generateKeyPairSync, createHash, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  copyFileSync,
} from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SHELL = resolve(HERE, '..');
const EXE = resolve(HERE, 'target', 'debug', 'shell-host.exe');
const BASELINE = resolve(SHELL, 'build', 'pcc-sandbox.js');
const VER = '9.9.9';

const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const pubB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

const work = mkdtempSync(join(tmpdir(), 'pcc-upd-'));
const serveDir = join(work, 'serve');
const updDir = join(work, 'updates');
mkdirSync(serveDir, { recursive: true });
mkdirSync(updDir, { recursive: true });

const bundleName = `pocketcc-headless-${VER}.js`;
const bundlePath = join(serveDir, bundleName);
copyFileSync(BASELINE, bundlePath);
const bundleBytes = readFileSync(bundlePath);
const sha = createHash('sha256').update(bundleBytes).digest('hex');
const sigData = Buffer.from(`${VER}\n${sha}`, 'utf8');
const sig = sign('sha256', sigData, { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString(
  'base64',
);
const manifest = {
  latest: VER,
  file: bundleName,
  sha256: sha,
  sig,
  sigAlg: 'ecdsa-p256-sha256',
  notes: 'test',
};
writeFileSync(join(serveDir, 'headless.json'), JSON.stringify(manifest));

const server = createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (u.pathname === '/headless.json') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(manifest));
  }
  if (u.pathname === '/' + bundleName) {
    res.writeHead(200, { 'content-type': 'application/javascript' });
    return res.end(bundleBytes);
  }
  res.writeHead(404);
  res.end('not found');
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const port = server.address().port;
const base = `http://127.0.0.1:${port}/`;

function runHost(ms) {
  return new Promise((resolveRun) => {
    const child = spawn(
      EXE,
      [
        '--account',
        'test1',
        '--run-ms',
        '8000',
        '--update-url',
        base,
        '--update-pubkey',
        pubB64,
        '--update-dir',
        updDir,
      ],
      { cwd: SHELL },
    );
    let out = '';
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (out += d.toString()));
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch (e) {}
    }, ms);
    child.on('exit', () => {
      clearTimeout(timer);
      resolveRun(out);
    });
  });
}

// 1) 首次启动：本地无缓存 → 应使用 baseline，同时后台发现并下载更新
const out1 = await runHost(2500);
const dlLine = out1.split('\n').filter((l) => l.includes('[update]'));
console.log('--- run1 update lines ---');
console.log(dlLine.join('\n'));
const cacheFile = join(updDir, 'cache.json');
const cachedBundle = join(updDir, 'bundle.js');
const okDownloaded =
  dlLine.some((l) => l.includes('downloaded v' + VER)) &&
  existsSync(cacheFile) &&
  existsSync(cachedBundle);
const okBaseline1 = dlLine.some((l) => l.includes('from=baseline'));

// 2) 再次启动：应直接加载已验签缓存 bundle
const out2 = await runHost(1500);
const lines2 = out2.split('\n').filter((l) => l.includes('[update]'));
console.log('--- run2 update lines ---');
console.log(lines2.join('\n'));
const okCached =
  lines2.some((l) => l.includes('from=cache') && l.includes('ver=' + VER)) &&
  lines2.some((l) => l.includes('bundle.js'));
const okUptodate = lines2.some((l) => l.includes('uptodate'));

// 3) 篡改缓存 bundle → 启动验签失败，回退 baseline
writeFileSync(cachedBundle, Buffer.concat([readFileSync(cachedBundle), Buffer.from('// tamper')]));
const out3 = await runHost(1200);
const lines3 = out3.split('\n').filter((l) => l.includes('[update]'));
console.log('--- run3 (tampered cache) update lines ---');
console.log(lines3.join('\n'));
const okFallback =
  lines3.some((l) => l.includes('cached bundle sha mismatch')) &&
  lines3.some((l) => l.includes('from=baseline'));

server.close();
console.log(JSON.stringify({ okDownloaded, okBaseline1, okCached, okUptodate, okFallback }));
if (!(okDownloaded && okBaseline1 && okCached && okUptodate && okFallback)) {
  console.error('UPDATER TEST FAILED');
  process.exit(1);
}
console.log('UPDATER TEST OK');
process.exit(0);
