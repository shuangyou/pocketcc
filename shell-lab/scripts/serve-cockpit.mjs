// shell-lab 本地 web 服务（cockpit 起步）：
//   /accounts   -> build/web/accounts.html（extension/src/popup.html 原文件 + chrome-shim）
//   /api/storage GET/POST -> popup 的 chrome.storage.local 适配（CRED_KEY 映射 accounts/*/cred.json）
//   /api/accounts -> 账号目录摘要（后续 cockpit 总览页用）
// 用法：node scripts/serve-cockpit.mjs [--port 8790] [--host 127.0.0.1] [--accounts-dir dir]
import http from 'node:http';
import { spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createHash, createPublicKey, verify as verifySignature } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkExtensionSync, readBuildInfoSync } from './lib/build-info.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const REPO = resolve(ROOT, '..');
const WEB_DIR = resolve(ROOT, 'build', 'web');
const COCKPIT_DIR = resolve(ROOT, 'web', 'cockpit');
const UPDATES_DIR = resolve(ROOT, 'updates');
const rootPkg = JSON.parse(readFileSync(resolve(REPO, 'package.json'), 'utf8'));

const argv = process.argv.slice(2);
const opt = {};
const positional = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) {
    if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) opt[a] = argv[++i];
    else opt[a] = true;
  } else positional.push(a);
}
const port = Number(opt['--port'] || positional[0] || process.env.PORT || 8790);
const host = String(opt['--host'] || '127.0.0.1');
const channel = String(process.env.PCC_CHANNEL || 'dev').trim();
globalThis.__PCC_CHANNEL__ = channel;

// 动态 import：先设 __PCC_CHANNEL__，让 constants/accounts-io 的 CRED_KEY 与 popup bundle 同通道
const { CRED_KEY, STARTUP_KEY } = await import('../../extension/src/core/constants.js');
const { UPDATE_PUBKEY_SPKI } = await import('../../extension/src/core/update-keys.js');
const { normalizeDoc } = await import('../../extension/src/core/accounts-io.js');
const { createAccountStore, DEFAULT_ACCOUNTS_DIR, listAccounts, validateAlias } =
  await import('./lib/account-store.mjs');

const accountsDir = resolve(opt['--accounts-dir'] || DEFAULT_ACCOUNTS_DIR);
// 实例控制 API 的服务端内部地址（浏览器不直连；经 /instance-api/* 同源反代，远程访问时只暴露 cockpit 端口）
const instanceApi = String(
  opt['--instance-api'] || process.env.PCC_INSTANCE_API || 'http://127.0.0.1:8787',
).replace(/\/$/, '');
// 多实例路由表：accounts/_instances.json = { "别名": "http://127.0.0.1:8788", ... }
// 浏览器用 /instance-api/<别名>/api/... 按账号访问实例，服务端再反代到内部地址
const instancesFile = resolve(opt['--instances-file'] || join(accountsDir, '_instances.json'));
let instances = {};
function loadInstances() {
  try {
    if (!existsSync(instancesFile)) {
      instances = {};
      return instances;
    }
    const j = JSON.parse(readFileSync(instancesFile, 'utf8'));
    if (j && typeof j === 'object' && !Array.isArray(j)) {
      const out = {};
      for (const [k, v] of Object.entries(j)) {
        if (typeof v === 'string' && v.trim()) out[String(k)] = v.trim().replace(/\/$/, '');
      }
      instances = out;
    }
  } catch (e) {
    console.warn('[cockpit] 读取 instances 文件失败:', e && e.message);
  }
  return instances;
}
loadInstances();
// 多账户实例启停管理：spawn Rust shell-host（常驻 --run-ms 0），写 accounts/<别名>/logs/instance.log，维护 _instances.json
const rustExeName = process.platform === 'win32' ? 'shell-host.exe' : 'shell-host';
function defaultRustBin() {
  for (const profile of ['release', 'debug']) {
    const p = join(ROOT, 'rust', 'target', profile, rustExeName);
    if (existsSync(p)) return p;
  }
  return join(ROOT, 'rust', 'target', 'debug', rustExeName);
}
const rustBin = resolve(opt['--rust-bin'] || defaultRustBin());
const instanceBasePort = Number(opt['--instance-base-port'] || 8800);
const updateUrlOpt = String(opt['--update-url'] || process.env.PCC_UPDATE_URL || '');
const managedInstances = new Map();
function writeInstancesFile(map) {
  try {
    mkdirSync(accountsDir, { recursive: true });
    writeFileSync(instancesFile, JSON.stringify(map, null, 2) + '\n', 'utf8');
  } catch (e) {
    console.warn('[cockpit] 写 instances 文件失败:', e && e.message);
  }
}
function saveInstanceUrl(alias, url) {
  loadInstances();
  const next = Object.assign({}, instances, { [alias]: url });
  instances = next;
  writeInstancesFile(next);
}
function removeInstanceUrl(alias) {
  loadInstances();
  if (!Object.prototype.hasOwnProperty.call(instances, alias)) return;
  const next = Object.assign({}, instances);
  delete next[alias];
  instances = next;
  writeInstancesFile(next);
}
function pickInstancePort() {
  loadInstances();
  const used = new Set();
  for (const m of managedInstances.values()) used.add(m.port);
  for (const v of Object.values(instances)) {
    const mm = /:(\d+)(?:\/|$)/.exec(String(v));
    if (mm) used.add(Number(mm[1]));
  }
  let p = instanceBasePort;
  while (used.has(p)) p++;
  return p;
}
function spawnManagedInstance(alias, port, body) {
  const accDir = join(accountsDir, alias);
  mkdirSync(join(accDir, 'logs'), { recursive: true });
  const url = `http://127.0.0.1:${port}`;
  const logFd = openSync(join(accDir, 'logs', 'instance.log'), 'a');
  const args = [
    '--account',
    alias,
    '--accounts-dir',
    accountsDir,
    '--control-port',
    String(port),
    '--run-ms',
    String(body && Number.isFinite(Number(body.runMs)) ? Number(body.runMs) : 0),
    ...frameArgs(),
  ];
  const updateUrl = (body && body.updateUrl) || updateUrlOpt;
  if (updateUrl) args.push('--update-url', String(updateUrl));
  const child = spawn(rustBin, args, {
    cwd: ROOT,
    env: Object.assign({}, process.env, { PCC_CHANNEL: channel }),
    stdio: ['ignore', logFd, logFd],
    windowsHide: true,
  });
  try {
    closeSync(logFd);
  } catch (e) {}
  managedInstances.set(alias, { child, port, url, startedAt: Date.now() });
  saveInstanceUrl(alias, url);
  child.on('exit', () => {
    const cur = managedInstances.get(alias);
    if (cur && cur.child === child) {
      managedInstances.delete(alias);
      removeInstanceUrl(alias);
    }
  });
  return { child, port, url };
}
process.on('exit', () => {
  for (const m of managedInstances.values()) {
    try {
      m.child.kill();
    } catch (e) {}
  }
});
const webStorePath = join(accountsDir, '_web-storage.json');
const frameConfigPath = join(accountsDir, '_frame-config.json');
const DEFAULT_FRAME_CONFIG = { loginHz: 60, runHz: 5, idleHz: 2 };
function clampFrameHz(v, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1, Math.min(60, Math.round(n * 10) / 10));
}
function loadFrameConfig() {
  let o = {};
  try {
    if (existsSync(frameConfigPath)) o = JSON.parse(readFileSync(frameConfigPath, 'utf8')) || {};
  } catch (e) {}
  return {
    loginHz: clampFrameHz(o.loginHz, DEFAULT_FRAME_CONFIG.loginHz),
    runHz: clampFrameHz(o.runHz, DEFAULT_FRAME_CONFIG.runHz),
    idleHz: clampFrameHz(o.idleHz, DEFAULT_FRAME_CONFIG.idleHz),
  };
}
function saveFrameConfig(cfg) {
  mkdirSync(accountsDir, { recursive: true });
  writeFileSync(frameConfigPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
}
function frameArgs() {
  const c = loadFrameConfig();
  return [
    '--frame-login-hz',
    String(c.loginHz),
    '--frame-run-hz',
    String(c.runHz),
    '--frame-idle-hz',
    String(c.idleHz),
  ];
}
async function pushFrameConfig(cfg) {
  loadInstances();
  const results = [];
  for (const [alias, url] of Object.entries(instances)) {
    try {
      const r = await fetch(url + '/api/frame-config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(cfg),
        signal: AbortSignal.timeout(3000),
      });
      const j = await r.json().catch(() => null);
      const ok = !!(r.ok && j && j.ok);
      results.push({
        alias,
        ok,
        error: ok ? undefined : (j && j.error) || 'HTTP ' + r.status,
      });
    } catch (e) {
      results.push({ alias, ok: false, error: String((e && e.message) || e) });
    }
  }
  return results;
}

function listStores() {
  if (!existsSync(accountsDir)) return [];
  const out = [];
  for (const ent of readdirSync(accountsDir)) {
    const p = join(accountsDir, ent);
    try {
      if (!statSync(p).isDirectory()) continue;
      out.push(createAccountStore({ rootDir: accountsDir, alias: validateAlias(ent) }));
    } catch (e) {
      // 非账号目录跳过
    }
  }
  return out;
}

/** 合并全部账号目录的 cred.json 为 popup 期望的 v2 文档（同 uid 取 lastLoginTime 最新） */
function readCombinedCredDoc() {
  const doc = { v: 2, entries: {} };
  for (const st of listStores()) {
    const d = st.loadCredDoc();
    for (const rec of Object.values(d.entries || {})) {
      const prev = doc.entries[rec.uid];
      if (!prev || (rec.lastLoginTime || 0) > (prev.lastLoginTime || 0)) doc.entries[rec.uid] = rec;
    }
  }
  return doc;
}

/** popup 保存整库 → 同步回各账号目录 cred.json（新账号建目录；删除条目只从 cred 移除，保留 storage/meta） */
function syncCredDoc(incomingRaw) {
  const normalized = normalizeDoc(incomingRaw);
  const stores = listStores();
  /** @type {Map<string, ReturnType<typeof createAccountStore>>} */
  const byUid = new Map();
  for (const st of stores) {
    for (const uid of Object.keys(st.loadCredDoc().entries || {})) {
      if (!byUid.has(uid)) byUid.set(uid, st);
    }
  }
  const keep = new Set(Object.keys(normalized.entries));
  for (const st of stores) {
    const d = st.loadCredDoc();
    let changed = false;
    for (const uid of Object.keys(d.entries || {})) {
      if (!keep.has(uid)) {
        delete d.entries[uid];
        changed = true;
      }
    }
    if (changed) st.saveCredDoc(d);
  }
  for (const [uid, rec] of Object.entries(normalized.entries)) {
    let st = byUid.get(uid);
    if (!st) {
      let alias = uid;
      if (existsSync(join(accountsDir, alias))) alias = `${uid}_${Date.now().toString(36)}`;
      try {
        st = createAccountStore({ rootDir: accountsDir, alias: validateAlias(alias) });
      } catch (e) {
        st = createAccountStore({ rootDir: accountsDir, alias: validateAlias('a_' + uid) });
      }
      byUid.set(uid, st);
    }
    const d = st.loadCredDoc();
    d.entries[uid] = rec;
    st.saveCredDoc(d);
    st.updateMeta({ uid: rec.uid, name: rec.name, serverId: rec.serverId, platform: rec.platform });
  }
  return readCombinedCredDoc();
}

function loadWebStore() {
  try {
    if (existsSync(webStorePath)) {
      const o = JSON.parse(readFileSync(webStorePath, 'utf8'));
      if (o && typeof o === 'object') return o;
    }
  } catch (e) {}
  return {};
}
function saveWebStore(obj) {
  mkdirSync(accountsDir, { recursive: true });
  writeFileSync(webStorePath, JSON.stringify(obj, null, 2), 'utf8');
}

/** 校验导入的 headless 更新包（清单 + 正文）：SHA-256 一致 + 官方 P-256 签名 + 沙箱入口标记 */
function verifyHeadlessPackage(manifest, bundleText) {
  if (!manifest || typeof manifest !== 'object')
    return { ok: false, error: '缺少 headless.json 清单' };
  const ver = String(manifest.latest || '').trim();
  const sha = String(manifest.sha256 || '')
    .trim()
    .toLowerCase();
  const sig = String(manifest.sig || '').trim();
  if (!ver || !sha || !sig) return { ok: false, error: '清单缺少 latest / sha256 / sig' };
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(ver))
    return { ok: false, error: '清单版本号非法：' + ver };
  if (typeof bundleText !== 'string' || !bundleText.trim())
    return { ok: false, error: '缺少插件 bundle 正文' };
  if (!bundleText.includes('__pccSandbox'))
    return {
      ok: false,
      error: '不是 headless 沙箱插件包（请选 pocketcc-headless-*.js，而不是 remote.js / 扩展 zip）',
    };
  const bytes = Buffer.from(bundleText, 'utf8');
  const got = createHash('sha256').update(bytes).digest('hex');
  if (got !== sha) return { ok: false, error: 'bundle SHA-256 与清单不一致' };
  let valid;
  try {
    const key = createPublicKey({
      key: Buffer.from(UPDATE_PUBKEY_SPKI, 'base64'),
      format: 'der',
      type: 'spki',
    });
    valid = verifySignature(
      'sha256',
      Buffer.from(`${ver}\n${sha}`, 'utf8'),
      { key, dsaEncoding: 'ieee-p1363' },
      Buffer.from(sig, 'base64'),
    );
  } catch (e) {
    return { ok: false, error: '验签异常：' + ((e && e.message) || e) };
  }
  if (!valid) return { ok: false, error: '签名校验失败：该包不是官方签名包' };
  return { ok: true, ver, sha, sig, bytes };
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}
function sendFile(res, file, mime) {
  if (!existsSync(file)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found (先跑 node scripts/build-web.mjs)');
    return;
  }
  res.writeHead(200, { 'content-type': mime, 'cache-control': 'no-store' });
  res.end(readFileSync(file));
}
function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolveBody, rejectBody) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        rejectBody(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    req.on('error', rejectBody);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const path = url.pathname;
    if (path === '/instance-api' || path.startsWith('/instance-api/')) {
      const rest = path.slice('/instance-api'.length) || '/';
      const segs = rest.split('/').filter(Boolean);
      let targetBase = instanceApi;
      let targetPath = rest;
      if (segs.length > 0 && segs[0] !== 'api') {
        loadInstances();
        const alias = segs[0];
        if (Object.prototype.hasOwnProperty.call(instances, alias)) {
          targetBase = instances[alias];
          targetPath = '/' + segs.slice(1).join('/');
        } else {
          return sendJson(res, 404, { ok: false, error: 'unknown instance alias: ' + alias });
        }
      }
      const target = targetBase + targetPath + url.search;
      try {
        const headers = {};
        if (req.headers['content-type']) headers['content-type'] = req.headers['content-type'];
        let body;
        if (req.method !== 'GET' && req.method !== 'HEAD') body = await readBody(req);
        const r = await fetch(target, { method: req.method, headers, body });
        const buf = Buffer.from(await r.arrayBuffer());
        res.writeHead(r.status, {
          'content-type': r.headers.get('content-type') || 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        });
        return res.end(buf);
      } catch (e) {
        return sendJson(res, 502, {
          ok: false,
          error: 'instance unreachable: ' + ((e && e.message) || e),
        });
      }
    }
    if (req.method === 'GET' && path === '/api/instances') {
      loadInstances();
      const running = {};
      for (const [alias, m] of managedInstances.entries()) {
        running[alias] = { pid: m.child.pid, port: m.port, url: m.url, startedAt: m.startedAt };
      }
      return sendJson(res, 200, { ok: true, aliases: Object.keys(instances), running });
    }
    if (req.method === 'POST' && path === '/api/instances/start') {
      try {
        const raw = await readBody(req);
        const body = raw ? JSON.parse(raw) : {};
        const alias = validateAlias(body && body.alias);
        if (managedInstances.has(alias)) {
          const m = managedInstances.get(alias);
          return sendJson(res, 200, {
            ok: true,
            alias,
            url: m.url,
            port: m.port,
            pid: m.child.pid,
            already: true,
          });
        }
        const accDir = join(accountsDir, alias);
        if (!existsSync(join(accDir, 'cred.json'))) {
          return sendJson(res, 404, { ok: false, error: 'account not found: ' + alias });
        }
        if (!existsSync(rustBin)) {
          return sendJson(res, 500, { ok: false, error: 'rust host binary not found: ' + rustBin });
        }
        const port = pickInstancePort();
        const url = `http://127.0.0.1:${port}`;
        mkdirSync(join(accDir, 'logs'), { recursive: true });
        const logFd = openSync(join(accDir, 'logs', 'instance.log'), 'a');
        const args = [
          '--account',
          alias,
          '--accounts-dir',
          accountsDir,
          '--control-port',
          String(port),
          '--run-ms',
          String(Number.isFinite(Number(body.runMs)) ? Number(body.runMs) : 0),
          ...frameArgs(),
        ];
        const updateUrl = body.updateUrl || updateUrlOpt;
        if (updateUrl) args.push('--update-url', String(updateUrl));
        const child = spawn(rustBin, args, {
          cwd: ROOT,
          env: Object.assign({}, process.env, { PCC_CHANNEL: channel }),
          stdio: ['ignore', logFd, logFd],
          windowsHide: true,
        });
        try {
          closeSync(logFd);
        } catch (e) {}
        managedInstances.set(alias, { child, port, url, startedAt: Date.now() });
        saveInstanceUrl(alias, url);
        child.on('exit', () => {
          const cur = managedInstances.get(alias);
          if (cur && cur.child === child) {
            managedInstances.delete(alias);
            removeInstanceUrl(alias);
          }
        });
        return sendJson(res, 200, { ok: true, alias, port, url, pid: child.pid });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: String((e && e.message) || e) });
      }
    }
    if (req.method === 'POST' && path === '/api/instances/stop') {
      try {
        const raw = await readBody(req);
        const body = raw ? JSON.parse(raw) : {};
        const alias = validateAlias(body && body.alias);
        const m = managedInstances.get(alias);
        if (!m)
          return sendJson(res, 404, { ok: false, error: 'not managed running instance: ' + alias });
        try {
          m.child.kill();
        } catch (e) {}
        managedInstances.delete(alias);
        removeInstanceUrl(alias);
        return sendJson(res, 200, { ok: true, alias });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: String((e && e.message) || e) });
      }
    }
    if (req.method === 'POST' && path === '/api/instances/restart') {
      try {
        const raw = await readBody(req);
        const body = raw ? JSON.parse(raw) : {};
        const alias = validateAlias(body && body.alias);
        const m = managedInstances.get(alias);
        if (!m)
          return sendJson(res, 404, { ok: false, error: 'not managed running instance: ' + alias });
        const port = m.port;
        try {
          m.child.kill();
        } catch (e) {}
        managedInstances.delete(alias);
        setTimeout(() => {
          try {
            spawnManagedInstance(alias, port, body);
            console.log('[cockpit] restarted instance %s on port %d', alias, port);
          } catch (e) {
            console.warn('[cockpit] restart instance %s failed:', alias, e && e.message);
          }
        }, 800);
        return sendJson(res, 200, { ok: true, alias, port, restarting: true });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: String((e && e.message) || e) });
      }
    }
    if (req.method === 'GET' && (path === '/' || path === '/cockpit' || path === '/cockpit/')) {
      return sendFile(res, join(COCKPIT_DIR, 'index.html'), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && path === '/cockpit.js') {
      return sendFile(res, join(COCKPIT_DIR, 'overview.js'), 'text/javascript; charset=utf-8');
    }
    if (
      req.method === 'GET' &&
      (path === '/panel' || path === '/panel/' || path === '/panel.html')
    ) {
      return sendFile(res, join(ROOT, 'web', 'panel', 'index.html'), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && path === '/panel.js') {
      return sendFile(res, join(WEB_DIR, 'panel.js'), 'text/javascript; charset=utf-8');
    }
    if (req.method === 'GET' && path === '/panel-bridge-host.js') {
      return sendFile(res, join(WEB_DIR, 'panel-bridge-host.js'), 'text/javascript; charset=utf-8');
    }
    if (req.method === 'GET' && (path === '/accounts' || path === '/accounts/')) {
      return sendFile(res, join(WEB_DIR, 'accounts.html'), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && path === '/popup.js') {
      return sendFile(res, join(WEB_DIR, 'popup.js'), 'text/javascript; charset=utf-8');
    }
    if (req.method === 'GET' && path === '/chrome-shim.js') {
      return sendFile(res, join(WEB_DIR, 'chrome-shim.js'), 'text/javascript; charset=utf-8');
    }
    if (req.method === 'GET' && path === '/api/meta') {
      let sync = null;
      try {
        sync = await checkExtensionSync();
      } catch (e) {}
      return sendJson(res, 200, {
        version: rootPkg.version,
        channel,
        credKey: CRED_KEY,
        accountsDir,
        buildInfo: readBuildInfoSync(),
        extensionStale: !!(sync && sync.stale),
        extensionSrcHash: sync ? sync.currentHash : null,
      });
    }
    if (req.method === 'POST' && path === '/api/update/import') {
      let body;
      try {
        body = JSON.parse(await readBody(req, 64 * 1024 * 1024));
      } catch (e) {
        return sendJson(res, 400, {
          ok: false,
          error: '请求体解析失败：' + ((e && e.message) || e),
        });
      }
      const checked = verifyHeadlessPackage(
        body && body.manifest,
        body && typeof body.bundle === 'string' ? body.bundle : '',
      );
      if (!checked.ok) return sendJson(res, 400, checked);
      try {
        mkdirSync(UPDATES_DIR, { recursive: true });
        writeFileSync(join(UPDATES_DIR, 'bundle.js'), checked.bytes);
        writeFileSync(
          join(UPDATES_DIR, 'cache.json'),
          JSON.stringify(
            { v: 1, ver: checked.ver, sha256: checked.sha, sig: checked.sig, ts: Date.now() },
            null,
            2,
          ) + '\n',
        );
      } catch (e) {
        return sendJson(res, 500, {
          ok: false,
          error: '写入更新缓存失败：' + ((e && e.message) || e),
        });
      }
      return sendJson(res, 200, {
        ok: true,
        ver: checked.ver,
        sha256: checked.sha,
        dir: UPDATES_DIR,
        pendingRestart: true,
      });
    }
    if (req.method === 'GET' && path === '/api/frame-config') {
      return sendJson(res, 200, { ok: true, config: loadFrameConfig() });
    }
    if (req.method === 'POST' && path === '/api/frame-config') {
      try {
        const raw = await readBody(req);
        const body = raw ? JSON.parse(raw) : {};
        const src = body && body.config && typeof body.config === 'object' ? body.config : body;
        const cur = loadFrameConfig();
        const next = {
          loginHz:
            src && src.loginHz !== undefined ? clampFrameHz(src.loginHz, cur.loginHz) : cur.loginHz,
          runHz: src && src.runHz !== undefined ? clampFrameHz(src.runHz, cur.runHz) : cur.runHz,
          idleHz:
            src && src.idleHz !== undefined ? clampFrameHz(src.idleHz, cur.idleHz) : cur.idleHz,
        };
        saveFrameConfig(next);
        const applied = await pushFrameConfig(next);
        return sendJson(res, 200, { ok: true, config: next, applied });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: String((e && e.message) || e) });
      }
    }
    if (req.method === 'GET' && path === '/api/accounts') {
      return sendJson(res, 200, { accounts: listAccounts(accountsDir), accountsDir });
    }
    if (req.method === 'GET' && path === '/api/storage') {
      const keys = url.searchParams.getAll('key');
      if (!keys.length) {
        const out = Object.assign({}, loadWebStore());
        out[CRED_KEY] = readCombinedCredDoc();
        return sendJson(res, 200, out);
      }
      const webStore = loadWebStore();
      const out = {};
      for (const k of keys) {
        if (k === CRED_KEY) out[k] = readCombinedCredDoc();
        else if (Object.prototype.hasOwnProperty.call(webStore, k)) out[k] = webStore[k];
      }
      return sendJson(res, 200, out);
    }
    if (req.method === 'POST' && path === '/api/storage') {
      const body = JSON.parse((await readBody(req)) || '{}');
      if (!body || typeof body.key !== 'string')
        return sendJson(res, 400, { ok: false, error: 'key required' });
      if (body.key === CRED_KEY) {
        if (body.remove) {
          // 清空全部账号凭证条目（保留目录/storage）
          for (const st of listStores()) st.saveCredDoc({ v: 2, entries: {} });
          return sendJson(res, 200, { ok: true, accounts: 0 });
        }
        const doc = syncCredDoc(body.value);
        return sendJson(res, 200, { ok: true, accounts: Object.keys(doc.entries).length });
      }
      const webStore = loadWebStore();
      if (body.remove) delete webStore[body.key];
      else webStore[body.key] = body.value;
      saveWebStore(webStore);
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'POST' && path === '/api/storage/clear') {
      saveWebStore({});
      return sendJson(res, 200, { ok: true });
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  } catch (e) {
    console.error('[cockpit] request failed:', e && e.message);
    sendJson(res, 500, { ok: false, error: String((e && e.message) || e) });
  }
});

server.listen(port, host, () => {
  console.log(
    `[cockpit] listening http://${host}:${port}/ (总览)  /accounts (账号管理 · 扩展原页面)`,
  );
  console.log('[cockpit] channel=%s credKey=%s accountsDir=%s', channel, CRED_KEY, accountsDir);
  console.log(
    '[cockpit] 实例反代：/instance-api/* -> %s（服务端内部地址，浏览器不直连）',
    instanceApi,
  );
  console.log(
    '[cockpit] 总览=cockpit 新页面；账号管理=extension/src/popup.html + popup.js（chrome-shim 适配）',
  );
  checkExtensionSync()
    .then((s) => {
      if (s.stale) {
        console.log(
          '[cockpit] 注意：extension/src 与 shell 构建产物不一致（扩展已更新），请重跑 node scripts/build-all.mjs 并重启实例',
        );
      } else if (s.built) {
        console.log(
          '[cockpit] 扩展源码与 shell 产物一致 extHash=%s',
          String(s.currentHash || '').slice(0, 12),
        );
      }
    })
    .catch(() => {});
  // 包启动时随起的账号：--autostart/PCC_AUTOSTART_ALIASES 指定别名 + 账号管理页（扩展 popup）
  // 保存的「开机自启」勾选（STARTUP_KEY.uids，按 uid 映射到账号目录；delaySec/pinned 是浏览器标签专用参数，本机实例忽略）
  const autostart = [];
  const seenAlias = new Set();
  const addAlias = (a) => {
    if (!a || seenAlias.has(a)) return;
    seenAlias.add(a);
    autostart.push(a);
  };
  String(opt['--autostart'] || process.env.PCC_AUTOSTART_ALIASES || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .forEach(addAlias);
  try {
    const prefs = loadWebStore()[STARTUP_KEY];
    const wantedUids = new Set(
      (prefs && Array.isArray(prefs.uids) ? prefs.uids : []).map(String).filter(Boolean),
    );
    if (wantedUids.size) {
      const byUid = new Map();
      for (const a of listAccounts(accountsDir)) {
        const uid = String(a.uid || '');
        if (!uid || !wantedUids.has(uid)) continue;
        // 同一 uid 可能因测试目录存在多个别名：只取最近更新的一个，避免同账号双进程互踢
        const prev = byUid.get(uid);
        if (!prev || (a.updatedAt || 0) > (prev.updatedAt || 0)) byUid.set(uid, a);
      }
      for (const a of byUid.values()) addAlias(a.alias);
    }
  } catch (e) {
    console.warn('[cockpit] 读取账号管理页自启设置失败:', (e && e.message) || e);
  }
  for (const rawAlias of autostart) {
    try {
      const alias = validateAlias(rawAlias);
      if (!existsSync(join(accountsDir, alias, 'cred.json'))) {
        console.warn('[cockpit] autostart 跳过：账号不存在', alias);
        continue;
      }
      if (managedInstances.has(alias)) continue;
      const port = pickInstancePort();
      const r = spawnManagedInstance(alias, port, null);
      console.log('[cockpit] autostart %s pid=%d port=%d', alias, r.child.pid, port);
    } catch (e) {
      console.warn('[cockpit] autostart 失败 %s: %s', rawAlias, (e && e.message) || e);
    }
  }
});
