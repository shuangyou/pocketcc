// deno-boot: M0 探针——在 deno_core(V8) 单 realm 里喂游戏缓存脚本，跑到 boot() 为止
// 复用 stubs/dom.mjs + stubs/style.mjs（esbuild 打包，node:fs/path 走 host shim）
import { createDom } from '../../stubs/dom.mjs';
import { looseStyle } from '../../stubs/style.mjs';
import { installAutoLogin } from '../../stubs/auto-login.mjs';
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const G = globalThis;
G.__domDebug = 1;
const cacheDir = String(G.__hostCacheDir || '');
const BASE = 'https://warh5.rivergame.net/webgame/';
const allowNetwork = !!G.__hostAllowNetwork;
const runMsRaw = Number(G.__hostRunMs);
const runMs = Number.isFinite(runMsRaw) ? runMsRaw : 4000;

function strAny(a) {
  return a
    .map((x) => {
      if (typeof x === 'string') return x;
      if (x === undefined) return 'undefined';
      try {
        return JSON.stringify(x);
      } catch (e) {
        return String(x);
      }
    })
    .join(' ');
}
function hlog(prefix, args) {
  G.denoHost.log(prefix + ' ' + strAny(args) + '\n', false);
}
function hostMsg(msg) {
  G.denoHost.log(msg + '\n', false);
}
function fmtArgs(args) {
  let i = 0;
  const fmt = typeof args[0] === 'string' ? args[0] : '';
  if (!fmt) return strAny(args);
  let out = fmt.replace(/%[sdif]/g, (m) => {
    i++;
    const v = args[i];
    if (m === '%d' || m === '%i') return String(Number(v) || 0);
    return String(v);
  });
  for (let j = i + 1; j < args.length; j++) out += ' ' + strAny([args[j]]);
  return out;
}
function loadHostCred() {
  const p = String(G.__hostCredPath || '');
  if (!p) return null;
  try {
    const raw = G.denoHost.readFile(p);
    if (!raw || !raw.length) return null;
    const doc = JSON.parse(String(raw.toString('utf8')));
    const recs = Object.values(doc.entries || {});
    recs.sort((a, b) => (b.lastLoginTime || 0) - (a.lastLoginTime || 0));
    const rec = recs[0];
    if (!rec) return null;
    return {
      token: rec.serverInfoToken || rec.token || '',
      qqCode: rec.webgameqqCode || rec.qqCode || '',
    };
  } catch (e) {
    hostMsg('[cred] load err: ' + ((e && e.message) || e));
    return null;
  }
}
const hostCred = loadHostCred();
hostMsg(
  '[cred] loaded: ' +
    (hostCred && hostCred.token
      ? 'tokenLen=' + hostCred.token.length + ' hasQQ=' + !!hostCred.qqCode
      : 'none'),
);

// ---- 账号目录存储持久化（accounts/<alias>/storage.json，等价 Node account-store）----
const accountDir = String(G.__hostAccountDir || '');
const storagePath = accountDir ? accountDir + '/storage.json' : '';
const storageState = {
  v: 1,
  alias: accountDir ? accountDir.split(/[\\/]/).filter(Boolean).pop() : '',
  localStorage: {},
  bridge: {},
  updatedAt: 0,
};
if (storagePath) {
  try {
    const raw = G.denoHost.readFile(storagePath);
    if (raw && raw.length) {
      const doc = JSON.parse(String(raw.toString('utf8')));
      if (doc && doc.localStorage && typeof doc.localStorage === 'object') {
        for (const k of Object.keys(doc.localStorage))
          storageState.localStorage[k] = String(doc.localStorage[k]);
      }
      if (doc && doc.bridge && typeof doc.bridge === 'object') {
        for (const k of Object.keys(doc.bridge)) storageState.bridge[k] = doc.bridge[k];
      }
      if (doc && doc.alias) storageState.alias = String(doc.alias);
    }
  } catch (e) {
    hostMsg('[account] storage load err: ' + ((e && e.message) || e));
  }
}
let persistTimer = null;
function persistStorageNow() {
  if (!storagePath) return;
  storageState.updatedAt = Date.now();
  try {
    G.denoHost.writeFile(storagePath, JSON.stringify(storageState));
  } catch (e) {
    hostMsg('[account] storage save err: ' + ((e && e.message) || e));
  }
}
function persistStorageSoon() {
  if (!storagePath || persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistStorageNow();
  }, 800);
}

// ---- pocketcc 协议层宿主桥（对应 Node boot 的 __pcc*）----
G.__pccBridgeGet = (key) => {
  const k = String(key);
  return Object.prototype.hasOwnProperty.call(storageState.bridge, k)
    ? JSON.stringify(storageState.bridge[k])
    : undefined;
};
G.__pccBridgeSet = (key, json) => {
  const k = String(key);
  try {
    storageState.bridge[k] = JSON.parse(json);
  } catch (e) {
    storageState.bridge[k] = json;
  }
  persistStorageSoon();
};
G.__pccBridgeRemove = (key) => {
  delete storageState.bridge[String(key)];
  persistStorageSoon();
};
G.__pccRefreshCredential = (token, qqCode) => {
  const len = String(token || '').length;
  hostMsg('[cred] refreshCredential called (len=' + len + ')');
  const cp = String(G.__hostCredPath || '');
  if (cp && token) {
    try {
      const raw = G.denoHost.readFile(cp);
      const doc = JSON.parse(String(raw.toString('utf8')));
      const entries = doc.entries || {};
      const uid = G.__hostUid;
      const rec = uid && entries[uid] ? entries[uid] : Object.values(entries)[0];
      if (rec) {
        rec.serverInfoToken = String(token);
        if (qqCode) rec.webgameqqCode = String(qqCode);
        rec.savedAt = Date.now();
        rec.lastLoginTime = Date.now();
        G.denoHost.writeFile(cp, JSON.stringify(doc));
        hostMsg('[cred] rotated token persisted len=' + len);
      }
    } catch (e) {
      hostMsg('[cred] rotation save err: ' + ((e && e.message) || e));
    }
  }
  return undefined;
};
G.__hostDashcamStats = {
  batches: 0,
  lastStatus: 0,
  lastError: null,
  lastAt: 0,
  lastPath: '',
  lastPort: 0,
};
G.__pccDashcamFlush = (msg) => {
  const op = String((msg && msg.op) || '');
  const port = Number(msg && msg.port) || 7391;
  const isLog = op.indexOf('log') >= 0;
  const path = isLog ? 'log' : 'ingest';
  const headers = {
    'content-type': 'application/x-ndjson',
    'x-session': String((msg && msg.session) || ''),
    'x-run': String((msg && msg.run) || ''),
    'x-uid': String((msg && msg.uid) || 'anon'),
    'x-start': String((msg && msg.startTs) || ''),
    'x-note': encodeURIComponent(String((msg && msg.note) || '').slice(0, 200)),
    'x-done': msg && msg.done ? '1' : '',
  };
  let status = 0;
  try {
    status = G.__dashcamPost
      ? Number(
          G.__dashcamPost(port, path, JSON.stringify(headers), String((msg && msg.ndjson) || '')),
        )
      : 0;
  } catch (e) {
    status = 0;
  }
  const st = G.__hostDashcamStats;
  st.batches++;
  st.lastPort = port;
  st.lastPath = path;
  st.lastAt = Date.now();
  st.lastStatus = status;
  st.lastError = status >= 400 ? 'HTTP ' + status : status ? null : 'post failed';
  hostMsg(
    '[dashcam] flush op=' +
      op +
      ' len=' +
      String((msg && msg.ndjson) || '').length +
      ' status=' +
      status,
  );
};
G.__hostUid = null;
G.__pccLoaded = false;

const indexHtml = readFileSync(join(cacheDir, 'index.html'), 'utf8');
if (!indexHtml) throw new Error('missing index.html in ' + cacheDir);
const staticScripts = (indexHtml.match(/<script[^>]+src="([^"]+)"/g) || []).map(
  (m) => /src="([^"]+)"/.exec(m)[1],
);
const settingsRel = staticScripts.filter((r) => /settings\.[0-9a-f]+\.js$/.test(r))[0];
const mainRel = staticScripts.filter((r) => /^main\.[0-9a-f]+\.js$/.test(r))[0];
const engineMatch = indexHtml.match(/cocos2d-js-min\.[0-9a-f]+\.js/);
const engineRel = engineMatch ? engineMatch[0] : null;
hostMsg(
  '[deno-boot] entry: settings=' +
    settingsRel +
    ' main=' +
    mainRel +
    ' engine=' +
    engineRel +
    ' cache=' +
    cacheDir,
);
if (!settingsRel || !mainRel || !engineRel) throw new Error('index.html entry scripts missing');

let scriptHandler = null;
const dom = createDom({
  cacheDir,
  baseUrl: BASE,
  allowNetwork,
  log: (...a) => hlog('[dom]', a),
  onScriptElement: (el) => {
    if (scriptHandler) scriptHandler(el);
  },
});

// ---- sandbox globals on this realm ----
G.window = G;
G.self = G;
G.top = G;
G.parent = G;
G.globalThis = G;
G.closed = false;
G.name = '';
G.opener = null;

function makeMemStorage(persist) {
  const data = persist ? storageState.localStorage : {};
  const keys = Object.keys(data);
  return {
    getItem: (k) => {
      const key = String(k);
      return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null;
    },
    setItem: (k, v) => {
      const key = String(k);
      if (!Object.prototype.hasOwnProperty.call(data, key)) keys.push(key);
      data[key] = String(v);
      if (persist) persistStorageSoon();
    },
    removeItem: (k) => {
      const key = String(k);
      if (Object.prototype.hasOwnProperty.call(data, key)) {
        delete data[key];
        const i = keys.indexOf(key);
        if (i >= 0) keys.splice(i, 1);
        if (persist) persistStorageSoon();
      }
    },
    clear: () => {
      for (const k of keys) delete data[k];
      keys.length = 0;
      if (persist) persistStorageSoon();
    },
    key: (i) => (i >= 0 && i < keys.length ? keys[i] : null),
    get length() {
      return keys.length;
    },
  };
}

const baseUrl = new G.URL(BASE);
const locationObj = {
  href: baseUrl.href,
  protocal: baseUrl.protocol,
  protocol: baseUrl.protocol,
  host: baseUrl.host,
  hostname: baseUrl.hostname,
  origin: baseUrl.origin,
  port: '',
  pathname: baseUrl.pathname + 'index.html',
  search: '',
  hash: '',
  assign: (u) => hostMsg('[location.assign] ' + u),
  replace: (u) => hostMsg('[location.replace] ' + u),
  reload: () => hostMsg('[location.reload]'),
};

G.console = (() => {
  const mk =
    (level) =>
    (...a) => {
      const s = strAny(a);
      if (s.indexOf('Can not find vertex attribute') >= 0) return;
      G.denoHost.log('[' + level + '] ' + s + '\n', false);
    };
  return {
    log: mk('game'),
    info: mk('game'),
    warn: mk('warn'),
    error: mk('error'),
    debug: mk('debug'),
    trace: mk('trace'),
    table: mk('table'),
    time: () => {},
    timeEnd: () => {},
    group: () => {},
    groupEnd: () => {},
    assert: () => {},
    clear: () => {},
  };
})();
G.document = dom.document;
dom.document.defaultView = G;
G.navigator = {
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
};
G.location = locationObj;
G.history = {
  length: 1,
  state: null,
  pushState() {},
  replaceState() {},
  back() {},
  forward() {},
  go() {},
};
G.screen = {
  width: 1920,
  height: 1080,
  availWidth: 1920,
  availHeight: 1040,
  colorDepth: 24,
  pixelDepth: 24,
};
G.innerWidth = 1280;
G.innerHeight = 720;
G.outerWidth = 1280;
G.outerHeight = 720;
G.devicePixelRatio = 1;
G.scrollX = 0;
G.scrollY = 0;
G.pageXOffset = 0;
G.pageYOffset = 0;
G.frameElement = null;
G.localStorage = makeMemStorage(true);
G.sessionStorage = makeMemStorage(false);
G.XMLHttpRequest = dom.XMLHttpRequest;
G.Image = dom.FakeImage;
G.WebGLRenderingContext = function WebGLRenderingContext() {};
G.WebGL2RenderingContext = function WebGL2RenderingContext() {};
G.HTMLCanvasElement = dom.FakeCanvas;
G.HTMLImageElement = dom.FakeImage;
G.HTMLElement = dom.FakeElement;
G.HTMLDivElement = dom.FakeElement;
G.HTMLScriptElement = dom.FakeElement;
G.Element = dom.FakeElement;
G.Node = dom.FakeElement;
G.getComputedStyle = () => looseStyle();
G.matchMedia = () => ({
  matches: false,
  media: '',
  addListener() {},
  removeListener() {},
  addEventListener() {},
  removeEventListener() {},
});
G.Blob = function Blob(parts) {
  this.parts = parts;
  this.buffer = parts && parts[0] ? parts[0] : null;
};
G.File = G.Blob;
G.FileReader = class {
  readAsText() {}
  readAsArrayBuffer() {}
};
G.Buffer = G.Buffer || {
  from: (x, enc) => {
    if (typeof x === 'string' && enc === 'base64')
      return G.__ws ? G.__ws.decodeBinary(x) : new Uint8Array(0);
    if (x instanceof Uint8Array) return x;
    if (x instanceof ArrayBuffer) return new Uint8Array(x);
    if (x && x.buffer instanceof ArrayBuffer)
      return new Uint8Array(x.buffer, x.byteOffset || 0, x.byteLength);
    return new Uint8Array(x && x.length ? x : 0);
  },
  isBuffer: (x) => x instanceof Uint8Array,
  alloc: (n) => new Uint8Array(n),
  allocUnsafe: (n) => new Uint8Array(n),
  byteLength: (x) => (x && x.byteLength) || (typeof x === 'string' ? x.length : 0),
};
// TextEncoder/TextDecoder: leave undefined so engine's WebTextEncoding uses its bundled fallback codec
G.randomFill = (arr) => {
  if (arr && typeof arr === 'object' && typeof arr.length === 'number') {
    for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256);
  }
  return arr;
};
G.crypto = {
  getRandomValues(arr) {
    return G.randomFill(arr);
  },
  subtle: G.webcrypto && G.webcrypto.subtle ? G.webcrypto.subtle : {},
};
G.Event = class Event {
  constructor(type, init) {
    this.type = type;
    Object.assign(this, init || {});
  }
  preventDefault() {}
  stopPropagation() {}
};
G.CustomEvent = class CustomEvent {
  constructor(type, init) {
    this.type = type;
    this.detail = init && init.detail;
    Object.assign(this, init || {});
  }
  preventDefault() {}
  stopPropagation() {}
};
G.WebSocket = class FakeWebSocket {
  constructor(url, protocols) {
    this.url = String(url);
    this.protocols = protocols;
    this.readyState = 0;
    this.bufferedAmount = 0;
    this.binaryType = 'blob';
    this.onopen = null;
    this.onclose = null;
    this.onerror = null;
    this.onmessage = null;
    this._listeners = new Map();
    this._id = 0;
    this._pollTimer = null;
    this._closed = false;
    if (G.__ws && typeof G.__ws.connect === 'function') {
      try {
        this._id = G.__ws.connect(this.url);
        hostMsg('[ws] connecting: ' + this.url);
        this._pollTimer = setInterval(() => this._poll(), 15);
      } catch (e) {
        hostMsg('[ws] connect op failed: ' + ((e && e.message) || e));
      }
    } else {
      hostMsg('[ws] constructed (stub): ' + this.url);
    }
  }
  _poll() {
    if (!this._id || !G.__ws) return;
    let events = null;
    try {
      events = G.__ws.poll(this._id);
    } catch (e) {
      return;
    }
    if (!events || !events.length) return;
    for (const ev of events) {
      if (ev.t === 'open') {
        this.readyState = 1;
        hostMsg('[ws] open: ' + this.url);
        this._fire('open', { type: 'open', target: this });
      } else if (ev.t === 'text' || ev.t === 'binary') {
        let data = ev.d;
        if (ev.t === 'binary') {
          try {
            const u8 = G.__ws.decodeBinary(ev.d);
            data = u8.buffer;
          } catch (e) {
            data = ev.d;
          }
        } else if (this.binaryType !== 'arraybuffer') {
          data = ev.d;
        }
        const len =
          data && data.byteLength !== undefined ? data.byteLength : data ? data.length : 0;
        hostMsg('[ws] recv ' + len + ' bytes ' + ev.t + ' onmessage=' + typeof this.onmessage);
        this._fire('message', { type: 'message', data });
      } else if (ev.t === 'error') {
        hostMsg('[ws] error: ' + ev.d);
        this._fire('error', { type: 'error', error: ev.d, message: ev.d });
      } else if (ev.t === 'close') {
        hostMsg('[ws] close code=' + ev.code + ' reason=' + ev.reason);
        this.readyState = 3;
        this._cleanup();
        this._fire('close', { type: 'close', code: ev.code || 1000, reason: ev.reason || '' });
      }
    }
  }
  _cleanup() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
    if (this._id && G.__ws) {
      try {
        G.__ws.release(this._id);
      } catch (e) {}
    }
  }
  _fire(type, ev) {
    const evt = ev || { type, target: this };
    const h = this['on' + type];
    if (typeof h === 'function') {
      try {
        h.call(this, evt);
      } catch (e) {
        hostMsg('[ws.' + type + '] error ' + ((e && e.stack) || e));
      }
    }
    const s = this._listeners.get(type);
    if (s)
      for (const cb of [...s]) {
        try {
          cb.call(this, evt);
        } catch (e) {
          hostMsg('[ws.' + type + '] error ' + ((e && e.stack) || e));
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
    if (!this._id || !G.__ws) {
      hostMsg('[ws] send dropped (no connection)');
      return;
    }
    try {
      if (typeof data === 'string') {
        G.__ws.sendB64(this._id, G.__ws.encodeText(data), false);
      } else {
        let u8;
        if (data instanceof ArrayBuffer) u8 = new Uint8Array(data);
        else if (data && data.buffer instanceof ArrayBuffer)
          u8 = new Uint8Array(data.buffer, data.byteOffset || 0, data.byteLength);
        else if (data && typeof data.then === 'function') {
          data.then((b) => {
            const arr =
              b instanceof ArrayBuffer ? new Uint8Array(b) : new Uint8Array(b.buffer || b);
            G.__ws.sendB64(this._id, G.__ws.encodeBinary(arr), true);
          });
          return;
        } else u8 = new Uint8Array(data || []);
        G.__ws.sendB64(this._id, G.__ws.encodeBinary(u8), true);
      }
    } catch (e) {
      hostMsg('[ws] send failed: ' + ((e && e.message) || e));
    }
  }
  close() {
    this.readyState = 2;
    if (this._id && G.__ws) {
      try {
        G.__ws.close(this._id);
      } catch (e) {}
    } else {
      this._cleanup();
    }
  }
};
G.Audio = class FakeAudio extends dom.FakeElement {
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
};

G.addEventListener = (type, cb) => {
  G._listeners = G._listeners || new Map();
  if (!G._listeners.has(type)) G._listeners.set(type, new Set());
  G._listeners.get(type).add(cb);
};
G.removeEventListener = (type, cb) => {
  if (G._listeners) {
    const s = G._listeners.get(type);
    if (s) s.delete(cb);
  }
};
G.dispatchEvent = (ev) => {
  if (G._listeners) {
    const s = G._listeners.get(ev && ev.type);
    if (s) for (const cb of [...s]) cb.call(G, ev);
  }
  return true;
};
G.postMessage = (data, origin) => {
  setImmediate(() => {
    const ev = new G.Event('message');
    ev.data = data;
    ev.origin = !origin || origin === '*' ? locationObj.origin : String(origin);
    ev.source = G;
    ev.target = G;
    G.dispatchEvent(ev);
  });
};
G.open = () => null;
G.close = () => {};
G.focus = () => {};
G.blur = () => {};
G.alert = () => {};
G.confirm = () => true;
G.prompt = () => null;
G.scrollTo = () => {};
G.origin = baseUrl.origin;
G.isSecureContext = true;
G.onerror = null;
G.elvah5 = undefined;
G.AIHelpSupport = undefined;
G.OnlineServer = undefined;

// M4 埋点：boot 脚本耗时 / 进入 Home 时间 / rAF 回调耗时 P95
function nowMs() {
  try {
    return G.performance && typeof G.performance.now === 'function'
      ? G.performance.now()
      : Date.now();
  } catch (e) {
    return Date.now();
  }
}
const m4 = {
  startedAt: nowMs(),
  scriptMs: 0,
  bootAt: 0,
  homeAt: 0,
  pccInstalledAt: 0,
  frames: [],
};
function m4Summary() {
  const arr = m4.frames.slice().sort((a, b) => a - b);
  const n = arr.length;
  const sum = arr.reduce((s, x) => s + x, 0);
  const p95 = n ? arr[Math.min(n - 1, Math.ceil(n * 0.95) - 1)] : 0;
  return {
    processUpMs: Math.round(nowMs()),
    startedAtMs: Math.round(m4.startedAt),
    scriptMs: Math.round(m4.scriptMs),
    bootToHomeMs: m4.homeAt && m4.bootAt ? Math.round(m4.homeAt - m4.bootAt) : -1,
    homeAtMs: m4.homeAt ? Math.round(m4.homeAt) : -1,
    pccInstalledAtMs: m4.pccInstalledAt ? Math.round(m4.pccInstalledAt) : -1,
    frames: n,
    frameAvgMs: n ? Number((sum / n).toFixed(3)) : 0,
    frameP95Ms: Number(p95.toFixed(3)),
  };
}

// rAF driver：三档帧率（登录态 / 运行态 / 空闲态），默认 60 / 5 / 2 Hz，可由 cockpit 首页动态调整。
// 登录态=进入 Home 前；运行态=进入 Home 后；空闲态=Home 后 2 分钟无面板/配置类控制请求时自动降档。
// 本宿主无 Chrome 标签页挂起问题，降档纯为省 CPU；待帧定时器按申请时档位排期。
const FRAME_IDLE_AFTER_MS = 2 * 60 * 1000;
function clampFrameHz(v, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1, Math.min(60, Math.round(n * 10) / 10));
}
const frameCfg = {
  loginHz: clampFrameHz(G.__hostFrameLoginHz, 60),
  runHz: clampFrameHz(G.__hostFrameRunHz, 5),
  idleHz: clampFrameHz(G.__hostFrameIdleHz, 2),
};
let lastControlActivityAt = nowMs();
let lastFrameMode = '';
function frameStateNow() {
  let mode = 'login';
  if (m4.homeAt) {
    mode = nowMs() - lastControlActivityAt >= FRAME_IDLE_AFTER_MS ? 'idle' : 'run';
  }
  const hz =
    mode === 'login' ? frameCfg.loginHz : mode === 'idle' ? frameCfg.idleHz : frameCfg.runHz;
  return {
    mode,
    hz,
    intervalMs: Math.max(1, Math.round(1000 / hz)),
    idleAfterMs: FRAME_IDLE_AFTER_MS,
  };
}
function rafIntervalMs() {
  const st = frameStateNow();
  if (st.mode !== lastFrameMode) {
    lastFrameMode = st.mode;
    hostMsg('[raf] mode=' + st.mode + ' hz=' + st.hz + ' interval=' + st.intervalMs + 'ms');
  }
  return st.intervalMs;
}
function frameConfigJson() {
  const st = frameStateNow();
  return {
    ok: true,
    config: { loginHz: frameCfg.loginHz, runHz: frameCfg.runHz, idleHz: frameCfg.idleHz },
    mode: st.mode,
    hz: st.hz,
    intervalMs: st.intervalMs,
    idleAfterMs: st.idleAfterMs,
    idleRemainingMs:
      m4.homeAt && st.mode !== 'idle'
        ? Math.max(0, FRAME_IDLE_AFTER_MS - (nowMs() - lastControlActivityAt))
        : 0,
  };
}
function applyFrameConfig(input) {
  if (!input || typeof input !== 'object') return { ok: false, error: 'config object required' };
  const src = input.config && typeof input.config === 'object' ? input.config : input;
  const next = {};
  if (src.loginHz !== undefined) next.loginHz = clampFrameHz(src.loginHz, frameCfg.loginHz);
  if (src.runHz !== undefined) next.runHz = clampFrameHz(src.runHz, frameCfg.runHz);
  if (src.idleHz !== undefined) next.idleHz = clampFrameHz(src.idleHz, frameCfg.idleHz);
  if (!Object.keys(next).length) return { ok: false, error: 'loginHz/runHz/idleHz required' };
  Object.assign(frameCfg, next);
  lastFrameMode = '';
  hostMsg('[raf] frame-config updated ' + JSON.stringify(frameCfg));
  return frameConfigJson();
}
let rafSeq = 1;
const rafTimers = new Map();
G.requestAnimationFrame = (cb) => {
  const id = rafSeq++;
  const interval = rafIntervalMs();
  const t = setTimeout(() => {
    rafTimers.delete(id);
    const t0 = nowMs();
    try {
      cb(nowMs());
    } catch (e) {
      hostMsg('[raf] error ' + ((e && e.message) || e));
    }
    const dur = nowMs() - t0;
    if (m4.frames.length < 20000) m4.frames.push(dur);
  }, interval);
  rafTimers.set(id, t);
  return id;
};
G.cancelAnimationFrame = (id) => {
  const t = rafTimers.get(id);
  if (t) {
    clearTimeout(t);
    rafTimers.delete(id);
  }
};
G.webkitRequestAnimationFrame = G.requestAnimationFrame;
G.mozRequestAnimationFrame = G.requestAnimationFrame;

// ---- script loader (FakeElement onload from cache) ----
let errorCount = 0;
function recordError(where, e) {
  errorCount++;
  hostMsg('[error:' + where + '] ' + String((e && e.stack) || e).split('\n')[0]);
}
scriptHandler = (el) => {
  const url = el.src || el.getAttribute('src') || '';
  const abs = dom.cachePathOf(url);
  setTimeout(() => {
    const fail = (why) => {
      hostMsg('[script] FAIL ' + url + ' ' + why);
      const err = new G.Event('error');
      if (typeof el.onerror === 'function') el.onerror(err);
      el.dispatchEvent(err);
    };
    if (!abs || !existsSync(abs)) return fail(abs ? 'not in cache: ' + abs : 'unmapped url');
    try {
      const code = readFileSync(abs, 'utf8');
      const t0 = Date.now();
      const [res, er] = Deno.core.evalContext(code, 'file:///' + abs);
      if (er) throw er.thrown;
      hostMsg('[script] ' + url + ' (' + (Date.now() - t0) + 'ms, ' + code.length + 'b)');
      if (/assets\/Script\/index\.[0-9a-f]+\.js$/.test(url)) {
        try {
          const r = installAutoLogin(G, hostCred || { token: '', qqCode: '' }, (...a) =>
            hostMsg('[auto-login] ' + fmtArgs(a)),
          );
          hostMsg(
            '[auto-login] result: installed=' +
              r.installed +
              ' reason=' +
              (r.reason || '') +
              ' fields=' +
              JSON.stringify(r.fields || null),
          );
          if (r.fields && r.fields.uid) G.__hostUid = r.fields.uid;
          if (r.fields && r.fields.serverId) G.__hostServerId = r.fields.serverId;
        } catch (e) {
          hostMsg('[auto-login] install error: ' + ((e && e.message) || e));
        }
        const pccPath = String(G.__hostPccPath || '');
        if (pccPath) {
          try {
            if (!existsSync(pccPath)) throw new Error('missing pcc-sandbox.js: ' + pccPath);
            const pccCode = readFileSync(pccPath, 'utf8');
            const [pccRes, pccErr] = Deno.core.evalContext(pccCode, 'file:///' + pccPath);
            if (pccErr) throw pccErr.thrown;
            G.__pccLoaded = true;
            hostMsg(
              '[pcc] bundle loaded: net=' +
                !!(G.pocketcc && G.pocketcc.net) +
                ' reactor=' +
                !!(G.pocketcc && G.pocketcc.reactor) +
                ' hub=' +
                !!(G.pocketcc && G.pocketcc.activityHub),
            );
          } catch (e) {
            hostMsg('[pcc] bundle load error: ' + ((e && e.stack) || e));
          }
        }
      }
      const ev = new G.Event('load');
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
    hostMsg('[skip] ' + (label || rel) + ' not in cache');
    return false;
  }
  const code = readFileSync(file, 'utf8');
  const t0 = nowMs();
  try {
    const [res, er] = Deno.core.evalContext(code, 'file:///' + file);
    if (er) throw er.thrown;
    const dt = nowMs() - t0;
    m4.scriptMs += dt;
    hostMsg('[load] ' + (label || rel) + ' ok (' + dt.toFixed(1) + 'ms)');
    return true;
  } catch (e) {
    recordError('load:' + (label || rel), e);
    return false;
  }
}

hostMsg('[deno-boot] loading scripts...');
runScript(settingsRel);
runScript(mainRel);
for (const rel of staticScripts) {
  if (/^https?:/.test(rel) || rel === settingsRel || rel === mainRel) continue;
  runScript(rel);
}
runScript(engineRel, 'engine');
hostMsg(
  '[state] hasCCSettings=' +
    !!G._CCSettings +
    ' hasBoot=' +
    typeof G.boot +
    ' hasCC=' +
    typeof G.cc,
);

if (typeof G.boot === 'function') {
  try {
    m4.bootAt = nowMs();
    G.boot();
    hostMsg('[boot] called');
  } catch (e) {
    recordError('boot()', e);
  }
}

// M4：记录进入 Home 时间（独立于 pcc，一直轮询）
setInterval(() => {
  try {
    if (m4.homeAt) return;
    const sc = G.cc && G.cc.director && G.cc.director.getScene();
    if (sc && sc.name === 'Home') {
      m4.homeAt = nowMs();
      lastControlActivityAt = m4.homeAt;
      hostMsg('[m4] home reached at ' + Math.round(m4.homeAt) + 'ms');
    }
  } catch (e) {}
}, 200);

// pocketcc 协议层：等待进入 Home 场景后 install net hooks、setupStorage、lab.start / startConfiguredFeatures
if (G.__hostPccPath) {
  let pccInstalled = false;
  setInterval(() => {
    try {
      if (pccInstalled || !G.__pccLoaded) return;
      const scene = G.cc && G.cc.director && G.cc.director.getScene();
      if (!scene || scene.name !== 'Home') return;
      const net = G.pocketcc && G.pocketcc.net;
      if (!net) return;
      const ok = net.install();
      hostMsg('[pcc] net.install() -> ' + ok + ' secondary=' + net.secondaryStatus());
      if (!ok) return;
      pccInstalled = true;
      G.__pccInstalled = true;
      m4.pccInstalledAt = nowMs();
      net.setLog(true);
      setTimeout(() => {
        try {
          hostMsg('[pcc] secondary after hooks = ' + net.secondaryStatus());
          const uid = G.__hostUid;
          const ns = uid ? G.__pccSandbox.lab.setupStorage(uid) : null;
          hostMsg('[pcc] storage namespace = ' + ns);
          const info = G.__pccSandbox.lab.inspect();
          hostMsg('[pcc-inspect] ' + JSON.stringify(info));
          const r = G.__pccSandbox.lab.start();
          hostMsg('[pcc] lab.start() -> ' + JSON.stringify(r));
          if (typeof G.__pccSandbox.lab.startConfiguredFeatures === 'function') {
            G.__pccSandbox.lab
              .startConfiguredFeatures()
              .then((cr) => hostMsg('[pcc] startConfiguredFeatures() -> ' + JSON.stringify(cr)))
              .catch((e) =>
                hostMsg('[pcc] startConfiguredFeatures error: ' + ((e && e.stack) || e)),
              );
          }
        } catch (e) {
          hostMsg('[pcc] lab start error: ' + ((e && e.stack) || e));
        }
      }, 1000);
    } catch (e) {
      hostMsg('[pcc] step error: ' + ((e && e.stack) || e));
    }
  }, 200);
}

// ---- 控制 HTTP API：轮询 Rust 队列，用 lab/bridge 处理请求（与 Node boot 控制 API 同契约）----
if (G.__hostControl) {
  hostMsg('[control] js poll loop enabled');
  const controlReply = (req, status, body) => {
    try {
      G.denoHost.controlReply(req.id, status, JSON.stringify(body === undefined ? null : body));
    } catch (e) {}
  };
  const handleControl = (req) => {
    const method = String(req.method || 'GET').toUpperCase();
    let u;
    try {
      u = new G.URL(String(req.url || '/'), 'http://127.0.0.1');
    } catch (e) {
      return { status: 400, body: { ok: false, error: 'bad url' } };
    }
    const path = u.pathname;
    // 状态/功能列表/更新状态轮询不算「面板操作」，避免总览页轮询把空闲态永远顶住
    if (path !== '/api/status' && path !== '/api/features' && !path.startsWith('/api/update/')) {
      lastControlActivityAt = nowMs();
    }
    let body = {};
    if (req.body) {
      try {
        body = JSON.parse(req.body);
      } catch (e) {
        return { status: 400, body: { ok: false, error: 'bad json' } };
      }
    }
    if (path === '/api/frame-config') {
      if (method === 'GET') return { status: 200, body: frameConfigJson() };
      if (method === 'POST') {
        const r = applyFrameConfig(body);
        return { status: r.ok ? 200 : 400, body: r };
      }
      return { status: 405, body: { ok: false, error: 'method not allowed' } };
    }
    const lab = G.__pccSandbox && G.__pccSandbox.lab;
    if (method === 'GET' && path === '/api/status') {
      let runtime = null;
      let runtimeErr = null;
      try {
        runtime = lab && typeof lab.runtimeStatus === 'function' ? lab.runtimeStatus() : null;
      } catch (e) {
        runtimeErr = String((e && e.message) || e);
      }
      return {
        status: 200,
        body: {
          ok: true,
          alias: storageState.alias || null,
          uid: G.__hostUid || null,
          serverId: G.__hostServerId || null,
          pccLoaded: !!G.__pccLoaded,
          pccInstalled: !!G.__pccInstalled,
          runtime,
          runtimeErr,
          dashcam: G.__hostDashcamStats,
        },
      };
    }
    if (method === 'GET' && path === '/api/features') {
      return {
        status: 200,
        body: { ok: true, ids: lab && lab.featureIds ? lab.featureIds() : [] },
      };
    }
    if (path === '/api/bridge') {
      if (!accountDir) return { status: 400, body: { ok: false, error: 'account mode required' } };
      if (method === 'GET') {
        const key = u.searchParams.get('key') || '';
        if (!key) return { status: 400, body: { ok: false, error: 'key required' } };
        const raw = G.__pccBridgeGet(key);
        return {
          status: 200,
          body: {
            ok: true,
            found: raw !== undefined,
            value: raw === undefined ? undefined : JSON.parse(raw),
          },
        };
      }
      if (method === 'POST') {
        const op = body && body.op;
        const key = body && body.key;
        if (!key || typeof key !== 'string')
          return { status: 400, body: { ok: false, error: 'key required' } };
        if (op === 'get') {
          const raw = G.__pccBridgeGet(key);
          return {
            status: 200,
            body: {
              ok: true,
              found: raw !== undefined,
              value: raw === undefined ? undefined : JSON.parse(raw),
            },
          };
        }
        if (op === 'set') {
          G.__pccBridgeSet(key, JSON.stringify(body.value === undefined ? null : body.value));
          persistStorageSoon();
          return { status: 200, body: { ok: true } };
        }
        if (op === 'remove') {
          G.__pccBridgeRemove(key);
          persistStorageSoon();
          return { status: 200, body: { ok: true } };
        }
        return { status: 400, body: { ok: false, error: 'unknown op' } };
      }
    }
    if (method === 'POST' && path === '/api/feat/config') {
      if (!lab || typeof lab.setFeatConfig !== 'function')
        return { status: 503, body: { ok: false, error: 'pcc not ready' } };
      const r = lab.setFeatConfig(body && body.id, body && body.cfg);
      return { status: r && r.ok ? 200 : 400, body: r };
    }
    if (method === 'POST' && path === '/api/feat/panel-config') {
      if (!lab || typeof lab.applyPanelConfig !== 'function')
        return { status: 503, body: { ok: false, error: 'pcc not ready' } };
      const r = lab.applyPanelConfig(body && body.id, body && body.cfg);
      return { status: r && r.ok ? 200 : 400, body: r };
    }
    if (method === 'GET' && path === '/api/panel/snapshot') {
      if (!lab || typeof lab.panelSnapshot !== 'function')
        return { status: 503, body: { ok: false, error: 'pcc not ready' } };
      return Promise.resolve(lab.panelSnapshot()).then((snap) => ({ status: 200, body: snap }));
    }
    return { status: 404, body: { ok: false, error: 'not found' } };
  };
  setInterval(() => {
    let reqs = [];
    try {
      reqs = JSON.parse(G.denoHost.controlPoll());
    } catch (e) {
      return;
    }
    if (!reqs || !reqs.length) return;
    for (const req of reqs) {
      let out;
      try {
        out = handleControl(req);
      } catch (e) {
        out = { status: 500, body: { ok: false, error: String((e && e.message) || e) } };
      }
      Promise.resolve(out)
        .then((resp) => {
          const r =
            resp && typeof resp === 'object' && 'status' in resp
              ? resp
              : { status: 200, body: resp };
          controlReply(req, r.status || 200, r.body);
        })
        .catch((e) => controlReply(req, 500, { ok: false, error: String((e && e.message) || e) }));
    }
  }, 30);
}

G.__denoProbe = {
  errorCount,
  cacheDir,
  runMs,
};

// stop timer: runMs > 0 时跑完后取消所有定时器让事件循环退出；0 = 常驻（由进程/管理端停止）
if (runMs > 0) {
  setTimeout(() => {
    hostMsg('[deno-boot] stopping timers after ' + runMs + 'ms');
    try {
      hostMsg('[m4] ' + JSON.stringify(m4Summary()));
    } catch (e) {}
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    persistStorageNow();
    G.__stopAllTimers();
  }, runMs);
}
