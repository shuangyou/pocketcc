// M0-M2 探针：把 cache/ 里的游戏脚本喂进 vm 沙箱 + 假 DOM/WebGL，看能 boot/login 到哪一步
// 用法：node scripts/boot.mjs [msToRun=3000] [cacheDir] [--net] [--cred creds.json] [--token <t>] [--qq <code>] [--uid <uid>]
//   --net 允许同源/游戏自家域的资源按需回源落 cache；--cred 支持扩展导出库 {v:2,entries:{}} 或裸 {token,qqCode}
import vm from 'node:vm';
import http from 'node:http';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomFillSync, webcrypto } from 'node:crypto';
import { createDom } from '../stubs/dom.mjs';
import { looseStyle } from '../stubs/style.mjs';
import { installAutoLogin, tokenFields } from '../stubs/auto-login.mjs';
import {
  mergeRecords,
  normalizeRecord,
  updateTokenInDoc,
} from '../../extension/src/core/accounts-io.js';
import { CRED_SCHEMA } from '../../extension/src/core/constants.js';
import { sendDashcam } from '../../extension/src/core/dashcam-forward.js';
import {
  createAccountStore,
  DEFAULT_ACCOUNTS_DIR,
  parseCredText,
  validateAlias,
} from './lib/account-store.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const rawArgv = process.argv.slice(2);
const flags = new Set();
const opt = {};
const positional = [];
for (let i = 0; i < rawArgv.length; i++) {
  const a = rawArgv[i];
  if (a.startsWith('--')) {
    flags.add(a);
    if (i + 1 < rawArgv.length && !rawArgv[i + 1].startsWith('--')) opt[a] = rawArgv[++i];
  } else {
    positional.push(a);
  }
}
const cacheDir = resolve(positional[1] || join(HERE, '..', 'cache'));
const runMs = Number(positional[0]) || 3000;
const allowNetwork = flags.has('--net');
const realWs = flags.has('--ws');
const pccMode = flags.has('--pcc');
let pccLoaded = false;
let pccInstalled = false;
const NodeWebSocket = globalThis.WebSocket;
// 沙箱 realm 的二进制构造器：宿主（Node）回来的 ArrayBuffer 必须转成沙箱 realm 的实例，
// 否则游戏里 `e.data instanceof ArrayBuffer` 为 false（跨 realm instanceof 恒假），二进制帧会被当 JSON 解析
let RealmUint8Array = null;
let RealmArrayBuffer = null;
const BASE = 'https://warh5.rivergame.net/webgame/';

/** 账号目录模式（--account <别名>）：cred/storage 持久化到 accounts/<别名>/ */
let accountStore = null;
if (opt['--account']) {
  try {
    accountStore = createAccountStore({
      rootDir: resolve(opt['--accounts-dir'] || DEFAULT_ACCOUNTS_DIR),
      alias: validateAlias(opt['--account']),
    });
  } catch (e) {
    console.error('[account]', e && e.message);
    process.exit(1);
  }
}
/** 账号库文档（扩展 v2 格式；解析/更新复用 extension/src/core/accounts-io.js，不在壳里另造格式） */
const credDoc = { v: CRED_SCHEMA, entries: {} };
/** token 轮换落盘路径（账号模式写账号目录 cred.json；否则不覆盖输入文件，默认 cred-rotated.json） */
function credOutPath() {
  if (accountStore) return accountStore.credPath;
  return opt['--save-cred'] || join(HERE, '..', 'cred-rotated.json');
}
/** 写回账号库文档（v2 聚合格式，可供扩展导入/--cred 回放） */
function saveCredDoc() {
  if (accountStore) {
    accountStore.saveCredDoc(credDoc);
    const rec = Object.values(credDoc.entries).sort(
      (a, b) => (b.lastLoginTime || 0) - (a.lastLoginTime || 0),
    )[0];
    if (rec) {
      accountStore.updateMeta({
        uid: rec.uid,
        name: rec.name,
        serverId: rec.serverId,
        platform: rec.platform,
      });
    }
  } else {
    writeFileSync(credOutPath(), JSON.stringify(credDoc, null, 2), 'utf8');
  }
}
/** 统一的 token 轮换落盘入口：boot 收尾与沙箱 cred-refresh 桥共用 */
function saveRotatedToken(token, qqCode) {
  const clean = String(token || '').replace(/[^A-Za-z0-9_\-+/=]/g, '');
  if (!clean) return { changed: false };
  let r = updateTokenInDoc(credDoc, clean, Date.now(), qqCode);
  if (!r.doc) {
    // 库中尚无该 uid（例如输入是裸 token）：用扩展 normalizeRecord 归一后补入
    const rec = normalizeRecord({ serverInfoToken: clean, webgameqqCode: qqCode });
    if (!rec) return { changed: false };
    credDoc.entries[rec.uid] = rec;
    r = { changed: true, uid: rec.uid, serverId: rec.serverId || 0 };
  }
  saveCredDoc();
  console.log('[cred] token rotated; saved:', credOutPath(), {
    serverId: r.serverId || 0,
    uid: r.uid || '',
    len: clean.length,
  });
  return { changed: true, uid: r.uid || '', serverId: r.serverId || 0 };
}

/**
 * 读凭证：
 * - 账号模式：从 accounts/<别名>/cred.json 读库（若同时给 --cred 则导入/合并后落盘）；
 * - 单文件模式：支持扩展导出的 {v:2,entries:{uid:rec}}、裸 {token,qqCode}、旧壳导出记录。
 * 解析统一走 scripts/lib/account-store.mjs → accounts-io.parseImport。
 */
function loadCred() {
  let token = opt['--token'] || '';
  let qqCode = opt['--qq'] || '';
  const credPath = opt['--cred'];
  if (accountStore) {
    Object.assign(credDoc.entries, accountStore.loadCredDoc().entries);
    if (credPath) {
      const abs = resolve(credPath);
      if (!existsSync(abs)) {
        console.error('凭证文件不存在:', abs);
        process.exit(1);
      }
      try {
        const { records } = parseCredText(readFileSync(abs, 'utf8'));
        const r = mergeRecords(credDoc, records);
        saveCredDoc();
        console.log('[account] imported credentials:', {
          alias: accountStore.alias,
          added: r.added,
          updated: r.updated,
        });
      } catch (e) {
        console.error('[account] 凭证文件无法识别:', abs, e && e.message);
        process.exit(1);
      }
    }
    if (!Object.keys(credDoc.entries).length && token) {
      const rec = normalizeRecord({ serverInfoToken: token, webgameqqCode: qqCode });
      if (rec) credDoc.entries[rec.uid] = rec;
    }
    const uidWanted = opt['--uid'];
    const rec =
      (uidWanted ? credDoc.entries[uidWanted] : null) ||
      Object.values(credDoc.entries).sort(
        (a, b) => (b.lastLoginTime || 0) - (a.lastLoginTime || 0),
      )[0] ||
      null;
    if (!rec) {
      console.error(
        `账号 ${accountStore.alias} 尚未导入凭证：先运行 node scripts/account.mjs add ${accountStore.alias} --cred <file>，或给 boot.mjs 加 --cred <file>`,
      );
      process.exit(1);
    }
    token = token || rec.serverInfoToken || '';
    qqCode = qqCode || rec.webgameqqCode || '';
    accountStore.updateMeta({
      uid: rec.uid,
      name: rec.name,
      serverId: rec.serverId,
      platform: rec.platform,
    });
    console.log('[account] using:', {
      alias: accountStore.alias,
      dir: accountStore.dir,
      uid: rec.uid,
      name: rec.name,
      serverId: rec.serverId,
      platform: rec.platform,
    });
  } else if (credPath) {
    const abs = resolve(credPath);
    if (!existsSync(abs)) {
      console.error('凭证文件不存在:', abs);
      process.exit(1);
    }
    let parsed;
    try {
      parsed = parseCredText(readFileSync(abs, 'utf8'));
    } catch (e) {
      console.error('[cred]', abs, e && e.message);
      process.exit(1);
    }
    const records = parsed.records || [];
    for (const rec of records) credDoc.entries[rec.uid] = rec;
    const uidWanted = opt['--uid'];
    const rec =
      (uidWanted ? credDoc.entries[uidWanted] : null) ||
      records.slice().sort((a, b) => (b.lastLoginTime || 0) - (a.lastLoginTime || 0))[0] ||
      null;
    if (!rec) {
      console.error('凭证文件中没有可识别的账号记录:', abs);
      process.exit(1);
    }
    token = token || rec.serverInfoToken || '';
    qqCode = qqCode || rec.webgameqqCode || '';
  }
  // LocalStorageUtils 落盘值是 JSON 字符串（带引号）或历史导出可能带转义，统一只留 base64 字符集
  token = String(token || '').replace(/[^A-Za-z0-9_\-+/=]/g, '');
  if (token && !Object.keys(credDoc.entries).length) {
    const rec = normalizeRecord({ serverInfoToken: token, webgameqqCode: qqCode });
    if (rec) credDoc.entries[rec.uid] = rec;
  }
  return { token, qqCode };
}
const cred = loadCred();
if (cred.token) {
  try {
    const f = tokenFields(cred.token);
    console.log('[cred] token supplied:', {
      ...f,
      tokenLen: cred.token.length,
      hasQQ: !!cred.qqCode,
    });
  } catch (e) {
    console.log('[cred] token decode failed:', e && e.message);
  }
}

let consoleLines = 0;
const MAX_LINES = Number(opt['--maxlines']) || 200;
const NOISE_RE = /Can not find vertex attribute|Error 3300|Error 3400|ActiveXObject/;
function logGame(level, args) {
  const text = args
    .map((a) => {
      if (typeof a === 'string') return a;
      try {
        return a instanceof Error ? a.message : JSON.stringify(a);
      } catch {
        return String(a);
      }
    })
    .join(' ');
  if (NOISE_RE.test(text)) return; // 引擎警告/图片假尺寸噪声，不占日志额度
  consoleLines++;
  if (consoleLines <= MAX_LINES) {
    console.log(`[game:${level}] ${text}`);
  } else if (consoleLines === MAX_LINES + 1) {
    console.log(`[game] ... (>${MAX_LINES} lines truncated)`);
  }
}

const errors = [];
function recordError(where, e) {
  // vm 抛错栈会带整行压缩源码（几 MB），只留前几帧并截断
  let msg;
  if (e && e.stack) {
    msg = String(e.stack)
      .split('\n')
      .slice(0, 8)
      .map((l) => (l.length > 260 ? l.slice(0, 260) + '…' : l))
      .join('\n');
  } else {
    msg = String(e);
  }
  errors.push(`${where}: ${msg}`);
  console.log(`[error:${where}] ${msg.split('\n')[0]}`);
}

// ── 读 index.html 找出当前版本的设置/外壳/引擎脚本 ─────────────────────────
const indexHtml = readFileSync(join(cacheDir, 'index.html'), 'utf8');
const staticScripts = [...indexHtml.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]);
const settingsRel = staticScripts.find((r) => /settings\.[0-9a-f]+\.js$/.test(r));
const mainRel = staticScripts.find((r) => /^main\.[0-9a-f]+\.js$/.test(r));
const engineMatch = indexHtml.match(/cocos2d-js-min\.[0-9a-f]+\.js/);
const engineRel = engineMatch ? engineMatch[0] : null;
if (!settingsRel || !mainRel || !engineRel) {
  console.error('缺少入口脚本:', { settingsRel, mainRel, engineRel });
  process.exit(1);
}
console.log('entry:', { settingsRel, mainRel, engineRel, cacheDir });

const dom = createDom({
  cacheDir,
  baseUrl: BASE,
  allowNetwork,
  log: (...a) => {
    // 埋点域 404 每秒刷屏，长跑时静音；其余 DOM 噪音保留
    const first = String(a[0] || '');
    if (first.includes('blocked url')) return;
    console.log('[dom]', ...a);
  },
  onScriptElement: (el) => {
    if (scriptHandler) scriptHandler(el);
  },
});
let scriptHandler = null;

// ── 沙箱全局 ───────────────────────────────────────────────────────────────
// 游戏 localStorage：账号模式下从 accounts/<别名>/storage.json 恢复，变更延迟落盘 + 退出同步兜底
const store = new Map(accountStore ? Object.entries(accountStore.loadLocalStorage()) : []);
let lsDirty = false;
let lsTimer = null;
function snapshotLocalStorage() {
  return Object.fromEntries(store);
}
function persistLocalStorageNow() {
  if (!accountStore) {
    lsDirty = false;
    return;
  }
  accountStore.flushLocalStorage(snapshotLocalStorage());
  lsDirty = false;
}
function markLocalStorageDirty() {
  if (!accountStore) return;
  lsDirty = true;
  if (lsTimer) return;
  lsTimer = setTimeout(() => {
    lsTimer = null;
    if (!lsDirty) return;
    try {
      accountStore.setLocalStorage(snapshotLocalStorage());
      lsDirty = false;
    } catch (e) {
      console.log('[account] localStorage 落盘失败:', e && e.message);
    }
  }, 1000);
  if (lsTimer && typeof lsTimer.unref === 'function') lsTimer.unref();
}
function makeStorage() {
  return {
    getItem: (k) => (store.has(String(k)) ? store.get(String(k)) : null),
    setItem: (k, v) => {
      store.set(String(k), String(v));
      markLocalStorageDirty();
    },
    removeItem: (k) => {
      if (store.delete(String(k))) markLocalStorageDirty();
    },
    clear: () => {
      store.clear();
      markLocalStorageDirty();
    },
    key: (i) => [...store.keys()][i] ?? null,
    get length() {
      return store.size;
    },
  };
}
if (accountStore) {
  process.on('exit', () => {
    try {
      if (lsTimer) {
        clearTimeout(lsTimer);
        lsTimer = null;
      }
      if (lsDirty) persistLocalStorageNow();
      accountStore.flush();
    } catch (e) {}
  });
}

const baseUrl = new URL(BASE);
const locationObj = {
  href: baseUrl.href,
  protocol: baseUrl.protocol,
  host: baseUrl.host,
  hostname: baseUrl.hostname,
  origin: baseUrl.origin,
  port: '',
  pathname: baseUrl.pathname + 'index.html',
  search: '',
  hash: '',
  assign: (u) => console.log('[location.assign]', u),
  replace: (u) => console.log('[location.replace]', u),
  reload: () => console.log('[location.reload]'),
};

const sandbox = {};
Object.assign(sandbox, {
  console: {
    log: (...a) => logGame('log', a),
    info: (...a) => logGame('info', a),
    warn: (...a) => logGame('warn', a),
    error: (...a) => logGame('error', a),
    debug: (...a) => logGame('debug', a),
    trace: (...a) => logGame('trace', a),
    table: (...a) => logGame('table', a),
    time: () => {},
    timeEnd: () => {},
    group: () => {},
    groupEnd: () => {},
    assert: () => {},
    clear: () => {},
  },
  setTimeout: (cb, ms, ...args) =>
    setTimeout(() => {
      try {
        cb(...args);
      } catch (e) {
        recordError('timer', e);
      }
    }, ms),
  clearTimeout: (id) => clearTimeout(id),
  setInterval: (cb, ms, ...args) =>
    setInterval(() => {
      try {
        cb(...args);
      } catch (e) {
        recordError('interval', e);
      }
    }, ms),
  clearInterval: (id) => clearInterval(id),
  queueMicrotask: (cb) =>
    queueMicrotask(() => {
      try {
        cb();
      } catch (e) {
        recordError('microtask', e);
      }
    }),
  performance: {
    now: () => performance.now(),
    timeOrigin: performance.timeOrigin,
    timing: {},
    mark: () => {},
    measure: () => {},
    getEntriesByName: () => [],
  },
  Date,
  Math,
  JSON,
  document: dom.document,
  navigator: {
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
    appName: 'Netscape',
    appVersion:
      '5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
    platform: 'Win32',
    language: 'zh-CN',
    languages: ['zh-CN', 'zh'],
    onLine: true,
    cookieEnabled: true,
    hardwareConcurrency: 4,
    deviceMemory: 8,
    maxTouchPoints: 0,
    vendor: 'Google Inc.',
    webdriver: false,
  },
  location: locationObj,
  history: {
    length: 1,
    state: null,
    pushState() {},
    replaceState() {},
    back() {},
    forward() {},
    go() {},
  },
  screen: {
    width: 1920,
    height: 1080,
    availWidth: 1920,
    availHeight: 1040,
    colorDepth: 24,
    pixelDepth: 24,
  },
  innerWidth: 1280,
  innerHeight: 720,
  outerWidth: 1280,
  outerHeight: 720,
  devicePixelRatio: 1,
  scrollX: 0,
  scrollY: 0,
  pageXOffset: 0,
  pageYOffset: 0,
  frameElement: null,
  localStorage: makeStorage(),
  sessionStorage: makeStorage(),
  XMLHttpRequest: dom.XMLHttpRequest,
  Image: dom.FakeImage,
  // 引擎能力检测看 window.WebGLRenderingContext 是否存在（不看 getContext 返回值）
  WebGLRenderingContext: function WebGLRenderingContext() {},
  WebGL2RenderingContext: function WebGL2RenderingContext() {},
  HTMLCanvasElement: dom.FakeCanvas,
  HTMLImageElement: dom.FakeImage,
  HTMLElement: dom.FakeElement,
  HTMLDivElement: dom.FakeElement,
  HTMLScriptElement: dom.FakeElement,
  Element: dom.FakeElement,
  Node: dom.FakeElement,
  getComputedStyle: () => looseStyle(),
  matchMedia: () => ({
    matches: false,
    media: '',
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
  }),
  atob: (s) => Buffer.from(String(s), 'base64').toString('latin1'),
  btoa: (s) => Buffer.from(String(s), 'latin1').toString('base64'),
  TextEncoder,
  TextDecoder,
  Blob,
  File: Blob,
  FileReader: class {
    readAsText() {}
    readAsArrayBuffer() {}
  },
  crypto: {
    getRandomValues(arr) {
      randomFillSync(arr);
      return arr;
    },
    subtle: webcrypto.subtle,
  },
  URL,
  URLSearchParams,
  AbortController: globalThis.AbortController,
  AbortSignal: globalThis.AbortSignal,
  Event: class Event {
    constructor(type, init = {}) {
      this.type = type;
      Object.assign(this, init);
    }
    preventDefault() {}
    stopPropagation() {}
  },
  CustomEvent: class CustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
    preventDefault() {}
    stopPropagation() {}
  },
  WebSocket: class FakeWebSocket {
    constructor(url, protocols) {
      this.url = url;
      this.protocols = protocols;
      this.readyState = 0;
      this.bufferedAmount = 0;
      this.binaryType = 'blob';
      this.onopen = null;
      this.onclose = null;
      this.onerror = null;
      this.onmessage = null;
      this._listeners = new Map();
      this._ws = null;
      if (realWs && typeof NodeWebSocket === 'function') {
        try {
          const ws = new NodeWebSocket(url, protocols);
          this._ws = ws;
          try {
            ws.binaryType = 'arraybuffer';
          } catch (e) {}
          ws.addEventListener('open', (ev) => {
            this.readyState = 1;
            console.log('[ws] open:', url);
            this._fire('open', ev);
          });
          ws.addEventListener('message', (ev) => {
            let d = ev.data;
            const len = d ? (d.byteLength ?? d.length ?? d.size ?? 0) : 0;
            const kind =
              d == null
                ? 'null'
                : typeof d === 'string'
                  ? 'string'
                  : (d.constructor && d.constructor.name) || typeof d;
            console.log('[ws] recv', len, 'bytes', kind, 'onmessage=' + typeof this.onmessage);
            if (realWs && RealmUint8Array && (d instanceof ArrayBuffer || ArrayBuffer.isView(d))) {
              const src = ArrayBuffer.isView(d)
                ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength)
                : new Uint8Array(d);
              const dst = new RealmUint8Array(src.length);
              dst.set(src);
              d = dst.buffer;
            }
            this._fire('message', { data: d });
          });
          ws.addEventListener('close', (ev) => {
            this.readyState = 3;
            console.log('[ws] close code=%s reason=%s', ev && ev.code, ev && ev.reason);
            this._fire('close', ev);
          });
          ws.addEventListener('error', (ev) => {
            console.log('[ws] error event');
            this._fire('error', ev);
          });
        } catch (e) {
          console.log('[ws] construct failed:', e && e.message);
        }
      } else {
        console.log('[ws] constructed (stub):', url);
      }
    }
    _fire(type, ev) {
      const evt = ev || { type, target: this };
      const h = this['on' + type];
      if (typeof h === 'function') {
        try {
          h.call(this, evt);
        } catch (e) {
          recordError('ws.' + type, e);
        }
      }
      const s = this._listeners.get(type);
      if (s) {
        for (const cb of [...s]) {
          try {
            cb.call(this, evt);
          } catch (e) {
            recordError('ws.' + type, e);
          }
        }
      }
    }
    addEventListener(type, cb) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(cb);
    }
    removeEventListener(type, cb) {
      const s = this._listeners.get(type);
      if (s) s.delete(cb);
    }
    send(data) {
      const len = data ? (data.byteLength ?? data.length ?? 0) : 0;
      console.log('[ws] send', len, 'bytes');
      if (this._ws) {
        try {
          this._ws.send(data);
        } catch (e) {
          console.log('[ws] send failed:', e && e.message);
        }
      }
    }
    close(code, reason) {
      if (this._ws) {
        try {
          this._ws.close(code, reason);
        } catch (e) {}
      }
      this.readyState = 2;
    }
  },
  Audio: class FakeAudio extends dom.FakeElement {
    constructor(src) {
      super('audio', dom.document);
      this.src = src || '';
      this.volume = 1;
      this.loop = false;
      this.currentTime = 0;
      this.paused = true;
      this.duration = 1;
      this.preload = 'auto';
    }
    play() {
      this.paused = false;
      return Promise.resolve();
    }
    pause() {
      this.paused = true;
    }
    load() {}
  },
  top: null,
  parent: null,
  self: null,
  closed: false,
  name: '',
  opener: null,
  origin: baseUrl.origin,
  isSecureContext: true,
  onerror: null,
  // 游戏代码里裸读 elvah5 / OnlineServer（浏览器里由 index 内联脚本/aihelp 挂到 window）
  elvah5: undefined,
  AIHelpSupport: undefined,
  OnlineServer: undefined,
});

sandbox.window = sandbox;
sandbox.self = sandbox;
sandbox.top = sandbox;
sandbox.parent = sandbox;
sandbox.globalThis = sandbox;
dom.document.defaultView = sandbox;
// 沙箱内协议层的 cred-refresh 桥回落到宿主统一的 token 轮换落盘入口（扩展 auto-login 同一 op）
sandbox.__pccRefreshCredential = (token, qqCode) => {
  try {
    return saveRotatedToken(token, qqCode);
  } catch (e) {
    console.log('[cred] refreshCredential failed:', e && e.message);
    return undefined;
  }
};
// 账号模式：协议层 storage bridge（后端的 pocketcc.config / data blob）落盘到账号目录 storage.json；
// 用 JSON 字符串跨 realm 传值，避免宿主 realm 对象被沙箱代码当作沙箱对象使用
if (accountStore) {
  sandbox.__pccBridgeGet = (key) => accountStore.bridgeGetRaw(key);
  sandbox.__pccBridgeSet = (key, json) => accountStore.bridgeSetRaw(key, json);
  sandbox.__pccBridgeRemove = (key) => accountStore.bridgeRemoveRaw(key);
}
// 抓包/日志上送：pcc-entry 收到 dashcam-flush/dashcam-log-flush 后调这里 → 复用 extension/core/dashcam-forward.js POST 本机 dashcam
const dashcamStats = {
  batches: 0,
  lastStatus: 0,
  lastError: null,
  lastAt: 0,
  lastPath: '',
  lastPort: 0,
};
sandbox.__pccDashcamFlush = (msg) => {
  const payload = {
    op: msg && msg.op,
    port: msg && msg.port,
    url: msg && msg.url,
    session: msg && msg.session,
    ndjson: msg && msg.ndjson,
    uid: msg && msg.uid,
    startTs: msg && msg.startTs,
    note: msg && msg.note,
    done: msg && msg.done,
    run: msg && msg.run,
  };
  try {
    dashcamStats.lastPort = Number(payload.port) || 0;
    sendDashcam(payload).then(
      (status) => {
        dashcamStats.batches++;
        dashcamStats.lastStatus = status;
        dashcamStats.lastAt = Date.now();
        dashcamStats.lastPath = String(payload.op || '').includes('log') ? 'log' : 'ingest';
        dashcamStats.lastError = status >= 400 ? 'HTTP ' + status : null;
      },
      (err) => {
        dashcamStats.lastError = String((err && err.message) || err);
      },
    );
  } catch (e) {
    dashcamStats.lastError = String((e && e.message) || e);
  }
};

// window 级事件与导航入口
const winListeners = new Map();
sandbox.addEventListener = (type, cb) => {
  if (!winListeners.has(type)) winListeners.set(type, new Set());
  winListeners.get(type).add(cb);
};
sandbox.removeEventListener = (type, cb) => {
  const s = winListeners.get(type);
  if (s) s.delete(cb);
};
sandbox.dispatchEvent = (ev) => {
  const s = winListeners.get(ev && ev.type);
  if (s) for (const cb of [...s]) cb.call(sandbox, ev);
  return true;
};
// storage.js 走 postMessage 桥：自派发 message 事件（source=window 满足其校验）
// 注意 vm 跨 realm：sandbox 外层对象 !== 沙箱内 window(globalThis 代理)，event.source 必须用内层 window
let RealmWindow = null;
sandbox.postMessage = (data, origin) => {
  setTimeout(() => {
    const ev = new sandbox.Event('message');
    ev.data = data;
    ev.origin = !origin || origin === '*' ? locationObj.origin : String(origin);
    ev.source = RealmWindow || sandbox;
    ev.target = RealmWindow || sandbox;
    sandbox.dispatchEvent(ev);
  }, 0);
};
sandbox.open = () => null;
sandbox.close = () => {};
sandbox.focus = () => {};
sandbox.blur = () => {};
sandbox.alert = () => {};
sandbox.confirm = () => true;
sandbox.prompt = () => null;
sandbox.scrollTo = () => {};

// rAF：M0 先用 16ms 定时器模拟（M1 再按 anti-throttle 降到 10Hz 并可切换）
let rafSeq = 1;
const rafTimers = new Map();
let frameCount = 0;
sandbox.requestAnimationFrame = (cb) => {
  const id = rafSeq++;
  const t = setTimeout(() => {
    rafTimers.delete(id);
    frameCount++;
    try {
      cb(performance.now());
    } catch (e) {
      recordError('raf', e);
    }
  }, 16);
  rafTimers.set(id, t);
  return id;
};
sandbox.cancelAnimationFrame = (id) => {
  const t = rafTimers.get(id);
  if (t) {
    clearTimeout(t);
    rafTimers.delete(id);
  }
};
sandbox.webkitRequestAnimationFrame = sandbox.requestAnimationFrame;
sandbox.mozRequestAnimationFrame = sandbox.requestAnimationFrame;

const ctx = vm.createContext(sandbox);
RealmWindow = vm.runInContext('window', ctx);
RealmUint8Array = vm.runInContext('Uint8Array', ctx);
RealmArrayBuffer = vm.runInContext('ArrayBuffer', ctx);
// 暴露给外部（boot.mjs）读用
ctx.__pccDebug = {
  errors,
  get frameCount() {
    return frameCount;
  },
};

/** --netlog：包一层 NetReciver.onMessage / NetMgr.NET.send*，打印业务报文 cmd 号（M2 排障用） */
function hookNetLog(sb) {
  try {
    const req = sb.__require;
    const NetReciver = req('NetReciver');
    const inst = NetReciver && NetReciver.getInstance && NetReciver.getInstance();
    if (inst && typeof inst.onMessage === 'function') {
      const orig = inst.onMessage;
      inst.onMessage = function (e, t) {
        try {
          const d = e && e.d;
          const dl = typeof d === 'string' ? d.length : (d && d.byteLength) || (d && d.length) || 0;
          console.log(
            '[net-in]',
            'cmd=' + (e && e.c),
            's=' + (e && e.s),
            'dlen=' + dl,
            'reqTime=' + t,
          );
        } catch (err) {}
        return orig.apply(this, arguments);
      };
      console.log('[netlog] NetReciver hooked');
    } else {
      console.log('[netlog] NetReciver.getInstance().onMessage missing');
    }
    const NetMgr = req('NetMgr');
    const netInst = NetMgr && NetMgr.NET;
    if (netInst) {
      for (const m of ['send', 'sendPB', 'sendPBV2']) {
        if (typeof netInst[m] === 'function') {
          const o = netInst[m];
          netInst[m] = function (...args) {
            try {
              const cmd = typeof args[0] === 'number' ? args[0] : (args[0] && args[0].cmd) || '?';
              console.log('[net-out]', m, 'cmd=' + cmd);
            } catch (err) {}
            return o.apply(this, args);
          };
        }
      }
      console.log('[netlog] NetMgr.NET hooked');
    } else {
      console.log('[netlog] NetMgr.NET missing');
    }
  } catch (e) {
    console.log('[netlog] hook failed:', e && e.message);
  }
}

// 假 <script> 加载：从 cache 读文件、在沙箱内执行、触发 onload/onerror（引擎 loadScript 走这条）
scriptHandler = (el) => {
  const url = el.src || el.getAttribute('src') || '';
  const abs = dom.cachePathOf(url);
  setTimeout(() => {
    const fail = (why) => {
      console.log('[script] FAIL', url, why);
      const err = new sandbox.Event('error');
      if (typeof el.onerror === 'function') el.onerror(err);
      el.dispatchEvent(err);
    };
    if (!abs || !existsSync(abs)) return fail(abs ? 'not in cache: ' + abs : 'unmapped url');
    try {
      const code = readFileSync(abs, 'utf8');
      const t0 = performance.now();
      vm.runInContext(code, ctx, { filename: url, timeout: 60000 });
      console.log(`[script] ${url} (${(performance.now() - t0).toFixed(0)}ms, ${code.length}b)`);
      // Script bundle 就位后立刻装免扫码登录 hook（早于 LoginFlowNode 的 serverList 请求）
      if (/assets\/Script\/index\.[0-9a-f]+\.js$/.test(url)) {
        try {
          const r = installAutoLogin(sandbox, cred, (...a) => console.log('[auto-login]', ...a));
          console.log('[auto-login] result:', {
            installed: r.installed,
            reason: r.reason,
            fields: r.fields,
          });
        } catch (e) {
          console.log('[auto-login] install error:', e && e.message);
        }
        if (flags.has('--netlog')) hookNetLog(sandbox);
        // 协议层 bundle：复用 extension 的 core/net.js + bus.js + reactor.js + activity-hub
        if (pccMode) {
          try {
            const pccPath = join(HERE, '..', 'build', 'pcc-sandbox.js');
            if (!existsSync(pccPath))
              throw new Error('缺少 build/pcc-sandbox.js，先跑 node scripts/build-pcc.mjs');
            vm.runInContext(readFileSync(pccPath, 'utf8'), ctx, {
              filename: 'pcc-sandbox.js',
              timeout: 60000,
            });
            pccLoaded = true;
            console.log('[pcc] bundle loaded:', {
              net: !!(sandbox.pocketcc && sandbox.pocketcc.net),
              reactor: !!(sandbox.pocketcc && sandbox.pocketcc.reactor),
              hub: !!(sandbox.pocketcc && sandbox.pocketcc.activityHub),
            });
          } catch (e) {
            recordError('pcc-load', e);
          }
        }
      }
      const ev = new sandbox.Event('load');
      if (typeof el.onload === 'function') el.onload(ev);
      el.dispatchEvent(ev);
    } catch (e) {
      recordError('script:' + url, e);
      fail('exec error');
    }
  }, 0);
};

function runScript(rel, label) {
  const file = join(cacheDir, rel);
  if (!existsSync(file)) {
    console.log(`[skip] ${label || rel} 不在 cache`);
    return false;
  }
  const code = readFileSync(file, 'utf8');
  const t0 = performance.now();
  try {
    vm.runInContext(code, ctx, { filename: rel, timeout: 60000 });
    console.log(`[load] ${label || rel} ok (${(performance.now() - t0).toFixed(0)}ms)`);
    return true;
  } catch (e) {
    recordError('load:' + (label || rel), e);
    return false;
  }
}

// 1) settings → main → 其余同源静态脚本（pingpp 等）→ 引擎
runScript(settingsRel);
runScript(mainRel);
for (const rel of staticScripts) {
  if (/^https?:/.test(rel) || rel === settingsRel || rel === mainRel) continue;
  runScript(rel);
}
runScript(engineRel, 'engine');

// 临时探针：对比 Node 壳里 config 资源走 asset 工厂的分支（--probe-asset）
if (flags.has('--probe-asset')) {
  try {
    vm.runInContext(
      `
try {
  if (typeof cc !== 'undefined' && cc.path && cc.path.extname) {
    const origExt = cc.path.extname;
    cc.path.extname = function (u) {
      const r = origExt.apply(this, arguments);
      if (String(u).indexOf('config_optim2') >= 0 || String(u).indexOf('zh_cn') >= 0)
        console.log('[ASSET-PROBE] extname ->', r, String(u).slice(-50));
      return r;
    };
  }
  if (typeof cc !== 'undefined' && cc.assetManager) {
    const am = cc.assetManager;
    if (am.factory && am.factory.create) {
      const origCreate = am.factory.create;
      am.factory.create = function (t, e, i, n, r) {
        if (String(t).indexOf('config_optim2') >= 0 || String(t).indexOf('zh_cn') >= 0)
          console.log('[ASSET-PROBE] factory.create ext=' + i + ' respType=' + typeof e + ' ctor=' + (e && e.constructor && e.constructor.name) + ' len=' + (e && e.length));
        return origCreate.apply(this, arguments);
      };
    }
    if (am.loadRemote) {
      const origLR = am.loadRemote;
      am.loadRemote = function (t, e, i) {
        if (String(t).indexOf('config_optim2') >= 0 || String(t).indexOf('zh_cn') >= 0)
          console.log('[ASSET-PROBE] loadRemote e.ext=' + (e && e.ext) + ' eType=' + typeof e + ' nargs=' + arguments.length);
        return origLR.apply(this, arguments);
      };
    }
    if (am.assets && am.assets.get) {
      const origGet = am.assets.get;
      am.assets.get = function (k) {
        const r = origGet.apply(this, arguments);
        if (r && String(k).indexOf('config_optim2') >= 0) {
          console.log('[ASSET-PROBE] assets.get ctor=' + (r.constructor && r.constructor.name) + ' _nativeAsset=' + typeof r._nativeAsset + ' _buffer=' + typeof r._buffer + ' text=' + typeof r.text + ' len=' + (r.text && r.text.length));
        }
        return r;
      };
    }
  }
} catch (e) { console.log('[ASSET-PROBE] hook err', e && e.message); }
`,
      ctx,
    );
  } catch (e) {
    console.log('[ASSET-PROBE] inject err:', e && e.message);
  }
}

console.log('[state]', {
  hasCCSettings: !!sandbox._CCSettings,
  hasBoot: typeof sandbox.boot,
  hasCC: typeof sandbox.cc,
  ccVersion: sandbox.cc && sandbox.cc.ENGINE_VERSION,
});

// 2) 调 boot()，给事件循环跑 runMs
if (typeof sandbox.boot === 'function') {
  try {
    sandbox.boot();
    console.log('[boot] called');
  } catch (e) {
    recordError('boot()', e);
  }
}
// 3) --pcc：进主城后 install net hook 并启动只读协议 feat（841 全量扫描）
let pccTimer = null;
if (pccMode) {
  pccTimer = setInterval(() => {
    try {
      if (pccInstalled || !pccLoaded) return;
      const scene = sandbox.cc && sandbox.cc.director && sandbox.cc.director.getScene();
      if (!scene || scene.name !== 'Home') return;
      const net = sandbox.pocketcc && sandbox.pocketcc.net;
      if (!net) return;
      const ok = net.install();
      console.log('[pcc] net.install() ->', ok, 'secondary=' + net.secondaryStatus());
      if (!ok) return;
      pccInstalled = true;
      net.setLog(true);
      setTimeout(() => {
        try {
          console.log('[pcc] secondary after hooks =', net.secondaryStatus());
          const fields = cred.token ? tokenFields(cred.token) : null;
          if (fields && fields.uid) {
            const ns = sandbox.__pccSandbox.lab.setupStorage(fields.uid);
            console.log('[pcc] storage namespace =', ns);
          }
          const info = sandbox.__pccSandbox.lab.inspect();
          console.log('[pcc-inspect]', JSON.stringify(info));
          const r = sandbox.__pccSandbox.lab.start();
          console.log('[pcc] lab.start() ->', r);
          if (typeof sandbox.__pccSandbox.lab.startConfiguredFeatures === 'function') {
            sandbox.__pccSandbox.lab
              .startConfiguredFeatures()
              .then((cr) => console.log('[pcc] startConfiguredFeatures() ->', cr))
              .catch((e) => console.log('[pcc] startConfiguredFeatures error:', e && e.stack));
          }
          if (flags.has('--hunt')) {
            const huntKey = opt['--hunt-key'] || 'kvk:9201';
            const huntMode = opt['--hunt-mode'] || 'single';
            const huntCount = Number(opt['--hunt-count'] || 1);
            const huntPresets = String(opt['--hunt-presets'] || '1')
              .split(',')
              .map((x) => Number(x))
              .filter((n) => n > 0);
            const huntCfg = {
              enabled: true,
              minStamina: Number(opt['--hunt-min-stamina'] || 0),
              autoRefill: false,
              presets: huntPresets,
              huntlist: [
                { key: huntKey, on: true, mode: huntMode, count: huntCount, lvMin: 0, lvMax: 0 },
              ],
            };
            try {
              const hr = sandbox.__pccSandbox.lab.startHunt(huntCfg);
              console.log('[pcc] startHunt() ->', JSON.stringify(hr));
            } catch (e) {
              console.log('[pcc] startHunt error:', e && e.stack);
            }
          }
        } catch (e) {
          console.log('[pcc] lab.start error:', e && e.stack);
        }
      }, 1000);
    } catch (e) {
      console.log('[pcc] step error:', e && e.stack);
    }
  }, 200);
}
// ── 实例控制 API（--control-port）：给 cockpit / 远程 UI 适配层做 RPC ──
// 只绑 127.0.0.1；不返回 token；bridge 存储操作落在账号目录 storage.json（仅 --account 模式）
let controlServer = null;
const controlPort = Number(opt['--control-port'] || 0);
if (controlPort > 0) {
  const send = (res, code, obj) => {
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
      'access-control-allow-headers': 'content-type',
    });
    res.end(JSON.stringify(obj));
  };
  const readJson = (req) =>
    new Promise((resolveBody, rejectBody) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > 2 * 1024 * 1024) {
          rejectBody(new Error('body too large'));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        try {
          resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
        } catch (e) {
          rejectBody(e);
        }
      });
      req.on('error', rejectBody);
    });
  controlServer = http.createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET,POST,OPTIONS',
          'access-control-allow-headers': 'content-type',
        });
        return res.end();
      }
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const path = url.pathname;
      const lab = sandbox.__pccSandbox && sandbox.__pccSandbox.lab;
      if (req.method === 'GET' && path === '/api/status') {
        let runtime = null;
        let runtimeErr = null;
        try {
          runtime = lab && typeof lab.runtimeStatus === 'function' ? lab.runtimeStatus() : null;
        } catch (e) {
          runtimeErr = String((e && e.message) || e);
        }
        const f = cred.token ? tokenFields(cred.token) : null;
        return send(res, 200, {
          ok: true,
          alias: accountStore ? accountStore.alias : null,
          uid: f ? f.uid : null,
          serverId: f ? f.serverId : null,
          pccLoaded,
          pccInstalled,
          runtime,
          runtimeErr,
          dashcam: dashcamStats,
        });
      }
      if (req.method === 'GET' && path === '/api/features') {
        return send(res, 200, { ok: true, ids: lab && lab.featureIds ? lab.featureIds() : [] });
      }
      if (req.method === 'GET' && path === '/api/bridge') {
        if (!accountStore) return send(res, 400, { ok: false, error: 'account mode required' });
        const key = url.searchParams.get('key') || '';
        if (!key) return send(res, 400, { ok: false, error: 'key required' });
        const raw = accountStore.bridgeGetRaw(key);
        return send(res, 200, {
          ok: true,
          found: raw !== undefined,
          value: raw === undefined ? undefined : JSON.parse(raw),
        });
      }
      if (req.method === 'POST' && path === '/api/bridge') {
        if (!accountStore) return send(res, 400, { ok: false, error: 'account mode required' });
        const body = await readJson(req);
        const op = body && body.op;
        const key = body && body.key;
        if (!key || typeof key !== 'string')
          return send(res, 400, { ok: false, error: 'key required' });
        if (op === 'get') {
          const raw = accountStore.bridgeGetRaw(key);
          return send(res, 200, {
            ok: true,
            found: raw !== undefined,
            value: raw === undefined ? undefined : JSON.parse(raw),
          });
        }
        if (op === 'set') {
          accountStore.bridgeSetRaw(
            key,
            JSON.stringify(body.value === undefined ? null : body.value),
          );
          return send(res, 200, { ok: true });
        }
        if (op === 'remove') {
          accountStore.bridgeRemoveRaw(key);
          return send(res, 200, { ok: true });
        }
        return send(res, 400, { ok: false, error: 'unknown op' });
      }
      if (req.method === 'POST' && path === '/api/feat/config') {
        if (!lab || typeof lab.setFeatConfig !== 'function') {
          return send(res, 503, { ok: false, error: 'pcc not ready' });
        }
        const body = await readJson(req);
        const r = lab.setFeatConfig(body && body.id, body && body.cfg);
        return send(res, r.ok ? 200 : 400, r);
      }
      if (req.method === 'POST' && path === '/api/feat/panel-config') {
        if (!lab || typeof lab.applyPanelConfig !== 'function') {
          return send(res, 503, { ok: false, error: 'pcc not ready' });
        }
        const body = await readJson(req);
        const r = lab.applyPanelConfig(body && body.id, body && body.cfg);
        return send(res, r.ok ? 200 : 400, r);
      }
      if (req.method === 'GET' && path === '/api/panel/snapshot') {
        if (!lab || typeof lab.panelSnapshot !== 'function') {
          return send(res, 503, { ok: false, error: 'pcc not ready' });
        }
        const snap = await lab.panelSnapshot();
        return send(res, 200, snap);
      }
      return send(res, 404, { ok: false, error: 'not found' });
    } catch (e) {
      send(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  });
  controlServer.listen(controlPort, '127.0.0.1', () => {
    console.log(`[control] listening http://127.0.0.1:${controlPort}`, {
      alias: accountStore ? accountStore.alias : null,
      pcc: pccMode,
    });
  });
  controlServer.unref();
}
const { promise: done, resolve: finish } = Promise.withResolvers();
setTimeout(finish, runMs);
await done;
if (controlServer) controlServer.close();
if (pccTimer) clearInterval(pccTimer);

console.log('[result]', {
  frameCount,
  consoleLines,
  errorCount: errors.length,
  errors: errors.slice(0, 10),
});
if (pccMode) {
  const lab = sandbox.__pccSandbox && sandbox.__pccSandbox.lab;
  console.log(
    '[pcc-result]',
    JSON.stringify({
      installed: pccInstalled,
      secondaryStatus:
        sandbox.pocketcc && sandbox.pocketcc.net ? sandbox.pocketcc.net.secondaryStatus() : null,
      rescan: lab ? lab.scanResult : null,
      reqEvents: lab ? lab.reqEvents : [],
      respEvents: lab ? lab.respEvents : [],
      snapshots: lab ? lab.snapshots.slice(0, 6) : [],
      snapshotCount: lab ? lab.snapshots.length : 0,
      labErrors: lab ? lab.errors : [],
      huntDiag: lab && typeof lab.huntDiag === 'function' ? lab.huntDiag() : null,
    }),
  );
}

// token 会随每次 serverlist 轮换：把沙箱 localStorage 里的最新值落盘（不覆盖输入文件，写到 cred-rotated.json）
try {
  // LocalStorageUtils.set 写的是 JSON 字符串（getItem 原始读回带引号），先解一层再清洗
  let latest = sandbox.localStorage.getItem('topwar_app_serverToken');
  let latestQQ = sandbox.localStorage.getItem('topwar_app_webgameqqCode') || '';
  try {
    const p = JSON.parse(latest);
    if (typeof p === 'string') latest = p;
  } catch (e) {}
  try {
    const p = JSON.parse(latestQQ);
    if (typeof p === 'string') latestQQ = p;
  } catch (e) {}
  latest = String(latest || '').replace(/[^A-Za-z0-9_\-+/=]/g, '');
  if (latest && latest !== cred.token) {
    saveRotatedToken(latest, latestQQ || cred.qqCode);
  } else if (latest) {
    console.log('[cred] token unchanged');
  } else {
    console.log('[cred] no token in sandbox localStorage');
  }
} catch (e) {
  console.log('[cred] save rotated token failed:', e && e.message);
}

// 账号模式收尾：游戏 localStorage + bridge 存储立即落盘，并打印账号目录摘要（不含 token）
if (accountStore) {
  try {
    if (lsTimer) {
      clearTimeout(lsTimer);
      lsTimer = null;
    }
    if (lsDirty) persistLocalStorageNow();
    accountStore.flush();
    console.log('[account] saved:', accountStore.summary());
  } catch (e) {
    console.log('[account] save failed:', e && e.message);
  }
}

// 收尾诊断：场景节点树 + 组件名（看游戏停在哪个界面/哪个组件）
try {
  const scene = sandbox.cc && sandbox.cc.director && sandbox.cc.director.getScene();
  function dumpTasks(list, indent) {
    if (!list) return;
    console.log(
      '[task]',
      indent +
        `TaskList "${list.text || ''}" idx=${list._taskIndex} done=${list._alreadyCompoleted} async=${list.asyncMode}`,
    );
    for (let i = 0; i < (list._tasks || []).length; i++) {
      const t = list._tasks[i];
      if (!t) continue;
      if (t._tasks) dumpTasks(t, indent + '  ');
      else
        console.log(
          '[task]',
          indent +
            `  [${i}] ${t.text || '?'} done=${!!t._alreadyCompoleted} begin=${!!t._alreadyBegin}` +
            ` overtime=${!!t._isOvertime} retry=${t.retryCounter || 0}/${t.retryMax || 0}` +
            (t._key ? ` key=${t._key}` : '') +
            (typeof t.getDebugInfo === 'function' ? ` dbg=${t.getDebugInfo()}` : ''),
        );
    }
  }
  let taskDumped = false;
  function dump(n, d) {
    if (!n || d > 5) return;
    const comps = n._components || [];
    const compNames = comps
      .map((c) => {
        if (!c) return '?';
        return (c.constructor && c.constructor.name) || c.__classname__ || '?';
      })
      .join(',');
    console.log(
      '[scene]',
      ' '.repeat(d * 2) + (n.name || '?'),
      compNames ? '[' + compNames + ']' : '',
    );
    for (let ci = 0; ci < comps.length; ci++) {
      const c = comps[ci];
      if (!c) continue;
      if (d >= 1) {
        const keys = Object.keys(c);
        console.log(
          '[comp]',
          n.name,
          ci,
          compNames.split(',')[ci],
          keys.length,
          keys.slice(0, 18).join(','),
        );
        if ('accUrlCount' in c || 'startTaskList' in c) {
          console.log(
            '[gamestart]',
            `errorCount=${c.errorCount} accUrlCount=${c.accUrlCount} hasStartTaskList=${!!c.startTaskList}`,
          );
          dumpTasks(c.startTaskList, 'start');
        }
      }
      if (!taskDumped && (c.mainTaskList || c.resTaskList)) {
        taskDumped = true;
        console.log('[task]', 'component keys:', Object.keys(c).slice(0, 40).join(','));
        dumpTasks(c.mainTaskList, 'main');
        dumpTasks(c.resTaskList, 'res');
        for (const k of Object.keys(c)) {
          if (/loginNode|progress|task/i.test(k) && typeof c[k] !== 'object') {
            console.log('[task]', `comp.${k} =`, c[k]);
          }
        }
      }
    }
    for (const c of n.children || []) dump(c, d + 1);
  }
  dump(scene, 0);
  if (!scene)
    console.log('[scene] <none>; cc.director exists =', !!(sandbox.cc && sandbox.cc.director));
} catch (e) {
  console.log('[scene] dump failed:', e && e.message);
}
process.exit(0);
