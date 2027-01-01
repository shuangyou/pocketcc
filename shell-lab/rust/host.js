// shell-lab Rust host bridge (lazy_loaded_js): JS host API + browser/TypeScript polyfills.
// Must stay 7-bit ASCII (embedded in extension).
(function () {
  const { core } = __bootstrap;
  const G = globalThis;

  // ---- Rust host ops bridge ----
  const denoHost = {
    get cwd() {
      return G.__hostCwd || '';
    },
    readFile: (p) => core.ops.op_host_read_file(String(p)),
    exists: (p) => core.ops.op_host_exists(String(p)),
    writeFile: (p, data) => core.ops.op_host_write_file(String(p), data),
    mkdir: (p) => core.ops.op_host_mkdir(String(p)),
    log: (text, isErr) => core.ops.op_host_log(String(text), !!isErr),
    controlPoll: () => core.ops.op_host_control_poll(),
    controlReply: (id, status, body) => core.ops.op_host_control_reply(id, status, body),
  };
  G.denoHost = denoHost;

  // ---- String / Array TypeScript builtins missing in deno_core ----
  const SP = String.prototype;
  if (!SP.padStart) {
    SP.padStart = function (len, ch) {
      let s = String(this);
      const fill = ch === undefined || ch === null ? ' ' : String(ch);
      while (s.length < len) s = fill + s;
      return s;
    };
  }
  if (!SP.padEnd) {
    SP.padEnd = function (len, ch) {
      let s = String(this);
      const fill = ch === undefined || ch === null ? ' ' : String(ch);
      while (s.length < len) s = s + fill;
      return s;
    };
  }
  if (!SP.repeat) {
    SP.repeat = function (n) {
      let out = '';
      const s = String(this);
      for (let i = 0; i < n; i++) out += s;
      return out;
    };
  }
  if (!SP.starts_with) {
    SP.starts_with = function (prefix, nocase) {
      const s = nocase ? String(this).toLowerCase() : String(this);
      const p = nocase ? String(prefix).toLowerCase() : String(prefix);
      return s.substring(0, p.length) === p;
    };
  }
  if (!SP.ends_with) {
    SP.ends_with = function (suffix, nocase) {
      const s = nocase ? String(this).toLowerCase() : String(this);
      const p = nocase ? String(suffix).toLowerCase() : String(suffix);
      return s.substring(s.length - p.length) === p;
    };
  }
  if (!SP.toLowercase)
    SP.toLowercase = function () {
      return String(this).toLowerCase();
    };
  if (!SP.toUppercase)
    SP.toUppercase = function () {
      return String(this).toUpperCase();
    };
  if (!SP.charCodeAt) {
    SP.charCodeAt = function (i) {
      return String(this).charCodeAt(i);
    };
  }
  if (!Array.prototype.every) {
    Array.prototype.every = function (cb) {
      for (let i = 0; i < this.length; i++) if (!cb(this[i], i)) return false;
      return true;
    };
  }

  // ---- URL ----
  function decodePct(s) {
    return String(s).replace(/%([0-9A-Fa-f]{2})/g, (m, h) => {
      let n = 0;
      for (let i = 0; i < h.length; i++) {
        const c = h.charCodeAt(i);
        n = n * 16 + (c <= 57 ? c - 48 : (c & 0xdf) - 55);
      }
      return String.fromCharCode(n);
    });
  }
  class URLSearchParams {
    constructor(search) {
      this._map = new Map();
      const s = String(search || '').replace(/^\?/, '');
      if (s) {
        for (const kv of s.split('&')) {
          if (!kv) continue;
          const i = kv.indexOf('=');
          const k = i < 0 ? kv : kv.substring(0, i);
          const v = i < 0 ? '' : kv.substring(i + 1);
          this._map.set(decodePct(k), decodePct(v));
        }
      }
    }
    get(k) {
      return this._map.get(String(k));
    }
    has(k) {
      return this._map.has(String(k));
    }
  }
  function splitUrlFull(u) {
    let rest = String(u);
    let hash = '';
    const hi = rest.indexOf('#');
    if (hi >= 0) {
      hash = rest.substring(hi);
      rest = rest.substring(0, hi);
    }
    let search = '';
    const qi = rest.indexOf('?');
    if (qi >= 0) {
      search = rest.substring(qi);
      rest = rest.substring(0, qi);
    }
    return { rest, search, hash };
  }
  class URL {
    constructor(url, base) {
      let u = String(url).trim();
      const b = base === undefined ? (G.location && G.location.href) || '' : String(base);
      if (!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(u)) {
        const bm = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)/.exec(String(b || ''));
        if (u.startsWith('//')) {
          u = (bm ? bm[1] : 'http') + ':' + u;
        } else if (u.startsWith('/')) {
          u = (bm ? bm[1] + '://' + bm[2] : 'http://') + u;
        } else {
          const bp = b ? b.substring(0, b.lastIndexOf('/') + 1) : '/';
          u = bp + u;
        }
      }
      const full = splitUrlFull(u);
      const rest = full.rest;
      const mm = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)(.*)$/.exec(rest) || [];
      this.protocol = (mm[1] || 'http') + ':';
      const hostpart = mm[2] || '';
      const pathpart = mm[3] || '/';
      const ci = hostpart.indexOf(':');
      if (ci >= 0) {
        this.hostname = hostpart.substring(0, ci);
        this.port = hostpart.substring(ci + 1);
      } else {
        this.hostname = hostpart;
        this.port = '';
      }
      this.host = this.hostname + (this.port ? ':' + this.port : '');
      this.origin = this.protocol + '//' + this.host;
      this.pathname = pathpart || '/';
      this.search = full.search;
      this.hash = full.hash;
      this.searchParams = new URLSearchParams(this.search);
      this.href = this.origin + this.pathname + this.search + this.hash;
    }
    toString() {
      return this.href;
    }
  }
  G.URL = URL;
  G.URLSearchParams = URLSearchParams;

  // ---- timers on Deno core ----
  const trackedTimers = new Set();
  function wrapTimer(cb, ms, args, isInterval) {
    const run = () => {
      try {
        if (typeof cb === 'function') cb.apply(undefined, args);
      } catch (e) {
        core.print('timer callback error: ' + ((e && e.stack) || e) + '\n', true);
      }
    };
    const t = isInterval
      ? core.createSystemInterval(run, ms, true)
      : core.createSystemTimer(run, ms, true);
    if (t) {
      trackedTimers.add(t);
      t.unref = () => core.unrefTimer(t);
      t.ref = () => core.refTimer(t);
    }
    return t;
  }
  G.setTimeout = (cb, ms, ...args) => wrapTimer(cb, ms, args, false);
  G.setInterval = (cb, ms, ...args) => wrapTimer(cb, ms, args, true);
  G.setImmediate = (cb, ...args) => wrapTimer(cb, 1, args, false);
  G.clearTimeout = (t) => {
    if (t) {
      trackedTimers.delete(t);
      core.cancelTimer(t);
    }
  };
  G.clearInterval = G.clearTimeout;
  G.__stopAllTimers = () => {
    for (const t of [...trackedTimers]) {
      try {
        core.cancelTimer(t);
      } catch (e) {}
    }
    trackedTimers.clear();
  };

  // ---- performance ----
  if (typeof G.performance === 'undefined' || typeof G.performance.now !== 'function') {
    G.performance = {
      timeOrigin: 0,
      now: () => {
        try {
          return core.ops.op_host_now_us() / 1000;
        } catch (e) {
          return Date.now();
        }
      },
      timing: {},
      mark: () => {},
      measure: () => {},
      getEntriesByName: () => [],
    };
  }

  // ---- AbortController / AbortSignal ----
  class AbortSignal {
    constructor() {
      this._listeners = [];
      this.aborted = false;
    }
    addEventListener(t, cb) {
      if (t === 'abort') this._listeners.push(cb);
    }
    removeEventListener(t, cb) {
      const i = this._listeners.indexOf(cb);
      if (i >= 0) this._listeners.splice(i, 1);
    }
    timeOut(ms) {}
    abort() {
      this.aborted = true;
      for (const cb of this._listeners) {
        try {
          cb({ type: 'abort', target: this });
        } catch (e) {}
      }
    }
  }
  class AbortController {
    constructor() {
      this.signal = new AbortSignal();
    }
    abort() {
      this.signal.abort();
    }
  }
  G.AbortController = AbortController;
  G.AbortSignal = AbortSignal;

  // ---- base64 helpers (atob / btoa) ----
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  function btoaImpl(s) {
    const str = String(s);
    const bytes = [];
    for (let i = 0; i < str.length; i++) bytes.push(str.charCodeAt(i) & 0xff);
    let out = '';
    for (let i = 0; i < bytes.length; i += 3) {
      const b0 = bytes[i];
      const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
      const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
      out += B64[b0 >> 2];
      out += B64[((b0 & 3) << 4) | (b1 >> 4)];
      out += i + 1 < bytes.length ? B64[((b1 & 15) << 2) | (b2 >> 6)] : '=';
      out += i + 2 < bytes.length ? B64[b2 & 63] : '=';
    }
    return out;
  }
  function atobImpl(s) {
    const str = String(s).replace(/[^A-Za-z0-9+/=]/g, '');
    const idx = (c) => B64.indexOf(c);
    let out = '';
    for (let i = 0; i < str.length; i += 4) {
      const c0 = idx(str[i]);
      const c1 = idx(str[i + 1]);
      const c2 = str[i + 2] === '=' || str[i + 2] === undefined ? -1 : idx(str[i + 2]);
      const c3 = str[i + 3] === '=' || str[i + 3] === undefined ? -1 : idx(str[i + 3]);
      out += String.fromCharCode(((c0 << 2) | (c1 >> 4)) & 0xff);
      if (c2 >= 0) out += String.fromCharCode((((c1 & 15) << 4) | (c2 >> 2)) & 0xff);
      if (c3 >= 0) out += String.fromCharCode((((c2 & 3) << 6) | c3) & 0xff);
    }
    return out;
  }
  G.btoa = (s) => btoaImpl(s);
  G.atob = (s) => atobImpl(s);

  // ---- base64 bytes helpers + utf8 encode for WebSocket transport ----
  function b64EncodeBytes(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i += 3) {
      const b0 = bytes[i] & 0xff;
      const b1 = i + 1 < bytes.length ? bytes[i + 1] & 0xff : 0;
      const b2 = i + 2 < bytes.length ? bytes[i + 2] & 0xff : 0;
      out += B64[b0 >> 2];
      out += B64[((b0 & 3) << 4) | (b1 >> 4)];
      out += i + 1 < bytes.length ? B64[((b1 & 15) << 2) | (b2 >> 6)] : '=';
      out += i + 2 < bytes.length ? B64[b2 & 63] : '=';
    }
    return out;
  }
  function b64DecodeBytes(str) {
    const s = String(str).replace(/[^A-Za-z0-9+/=]/g, '');
    const idx = (c) => B64.indexOf(c);
    const out = [];
    for (let i = 0; i < s.length; i += 4) {
      const c0 = idx(s[i]);
      const c1 = idx(s[i + 1]);
      const c2 = s[i + 2] === '=' || s[i + 2] === undefined ? -1 : idx(s[i + 2]);
      const c3 = s[i + 3] === '=' || s[i + 3] === undefined ? -1 : idx(s[i + 3]);
      if (c0 < 0 || c1 < 0) break;
      out.push(((c0 << 2) | (c1 >> 4)) & 0xff);
      if (c2 >= 0) out.push((((c1 & 15) << 4) | (c2 >> 2)) & 0xff);
      if (c3 >= 0) out.push((((c2 & 3) << 6) | c3) & 0xff);
    }
    const u8 = new Uint8Array(out.length);
    for (let i = 0; i < out.length; i++) u8[i] = out[i];
    return u8;
  }
  function utf8Encode(str) {
    const s = String(str);
    const out = [];
    for (let i = 0; i < s.length; i++) {
      let c = s.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
        const d = s.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) {
          c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
          i++;
        }
      }
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      else
        out.push(
          0xf0 | (c >> 18),
          0x80 | ((c >> 12) & 0x3f),
          0x80 | ((c >> 6) & 0x3f),
          0x80 | (c & 0x3f),
        );
    }
    return new Uint8Array(out);
  }
  G.__dashcamPost = (port, path, headersJson, body) => {
    try {
      return core.ops.op_host_dashcam_post(
        Number(port) || 0,
        String(path || 'ingest'),
        String(headersJson || '{}'),
        String(body || ''),
      );
    } catch (e) {
      return 0;
    }
  };
  G.__ws = {
    connect: (url) => core.ops.op_ws_connect(String(url)),
    sendB64: (id, b64, binary) => core.ops.op_ws_send(id, b64, !!binary),
    poll: (id) => {
      try {
        return JSON.parse(core.ops.op_ws_poll(id));
      } catch (e) {
        return [];
      }
    },
    close: (id) => core.ops.op_ws_close(id),
    release: (id) => core.ops.op_ws_release(id),
    encodeText: (s) => b64EncodeBytes(utf8Encode(s)),
    encodeBinary: (u8) => b64EncodeBytes(u8),
    decodeBinary: (b64) => b64DecodeBytes(b64),
  };

  // ---- Uint8Array -> utf8 text ----
  if (G.Uint8Array && G.Uint8Array.prototype) {
    const origU8ToStr = G.Uint8Array.prototype.toString;
    G.Uint8Array.prototype.toString = function (enc) {
      if (enc === 'utf8' || enc === 'utf-8') {
        try {
          return core.ops.op_host_u8_to_text(this);
        } catch (e) {
          return String(this.length);
        }
      }
      return origU8ToStr ? origU8ToStr.call(this) : String(this.length);
    };
  }

  // ---- fetch (synchronous via Rust op_host_curl for now; GET/HEAD only) ----
  let xhrSeq = 0;
  G.fetch = (url, init) => {
    const method = String((init && init.method) || 'GET').toUpperCase();
    const tmpDir = G.__hostTmpDir || String(G.__hostCwd || '.') + '/rust/tmp';
    const id = ++xhrSeq;
    const outPath = tmpDir + '/xhr-' + id + '.bin';
    let status = 0;
    let bodyBuf = null;
    try {
      if (method === 'GET' || method === 'HEAD') {
        status = core.ops.op_host_curl(String(url), outPath);
        if (status) bodyBuf = denoHost.readFile(outPath);
      }
    } catch (e) {
      status = 0;
    }
    const ok = status >= 200 && status < 300;
    if (!ok) denoHost.log('[fetch] ' + method + ' ' + status + ' ' + url + '\n', false);
    const textOf = () => (bodyBuf ? String(bodyBuf.toString('utf8')) : '');
    return {
      ok,
      status,
      statusText: ok ? 'OK' : status === 404 ? 'Not Found' : '',
      text: () => textOf(),
      json: () => JSON.parse(textOf()),
      arrayBuffer: () => bodyBuf || new Uint8Array(0),
    };
  };

  return {
    echo: (s) => core.ops.op_host_echo(s),
    readFile: denoHost.readFile,
    exists: denoHost.exists,
    writeFile: denoHost.writeFile,
    mkdir: denoHost.mkdir,
    log: denoHost.log,
    cwd: denoHost.cwd,
  };
})();
