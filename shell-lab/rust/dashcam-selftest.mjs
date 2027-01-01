// Rust 宿主 dashcam flush 实测：mock 接收器 7392，通过控制 API 打开 dashcam 后检查 POST
// 用法：node rust/dashcam-selftest.mjs
import http from 'node:http';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const EXE =
  process.platform === 'win32'
    ? join(ROOT, 'rust', 'target', 'debug', 'shell-host.exe')
    : join(ROOT, 'rust', 'target', 'debug', 'shell-host');
const PORT = 7392;
const batches = [];
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    batches.push({
      path: req.url,
      len: body.length,
      lines: body.trim() ? body.trim().split('\n').length : 0,
      session: req.headers['x-session'],
      uid: req.headers['x-uid'],
      sample: body.slice(0, 120),
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":1}');
  });
});
await new Promise((ok) => server.listen(PORT, '127.0.0.1', ok));

const child = spawn(
  EXE,
  [
    '--account',
    'test1',
    '--accounts-dir',
    join(ROOT, 'accounts'),
    '--control-port',
    '8797',
    '--run-ms',
    '30000',
  ],
  { cwd: ROOT, stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true },
);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function getJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(3000) });
  return r.json().catch(() => null);
}
let ready = false;
for (let i = 0; i < 25; i++) {
  try {
    const st = await getJson('http://127.0.0.1:8797/api/status');
    if (st && st.pccInstalled) {
      ready = true;
      break;
    }
  } catch (e) {}
  await sleep(1000);
}
let cfgResp = null;
if (ready) {
  const r = await fetch('http://127.0.0.1:8797/api/feat/panel-config', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      id: 'dashcam',
      cfg: { enabled: true, port: PORT, flushSec: 1, minLvl: 'debug' },
    }),
    signal: AbortSignal.timeout(5000),
  });
  cfgResp = await r.json();
  await sleep(5000);
}
try {
  child.kill();
} catch (e) {}
server.close();
const ingest = batches.filter((b) => b.path === '/ingest');
const logB = batches.filter((b) => b.path === '/log');
console.log(
  JSON.stringify(
    {
      ready,
      cfgResp,
      total: batches.length,
      ingest: ingest.length,
      ingestLines: ingest.reduce((s, b) => s + b.lines, 0),
      log: logB.length,
      logLines: logB.reduce((s, b) => s + b.lines, 0),
      sample: batches[0] || null,
    },
    null,
    2,
  ),
);
if (!ready || ingest.length === 0) process.exit(1);
process.exit(0);
