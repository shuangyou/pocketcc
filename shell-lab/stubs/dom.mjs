// 假 DOM / canvas / WebGL stub 层（纯 JS，换 JS 引擎零改动）
// 原则：只提供游戏 boot 期会摸到的面；摸不到的先空着，跑挂一个补一个。
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, normalize, sep } from 'node:path';

const noop = () => {};

/** 让对象字面量赋值/读 style 任意键都不炸 */
function looseObject(init = {}) {
  return new Proxy(init, {
    get(t, p) {
      if (p in t) return t[p];
      return '';
    },
    set(t, p, v) {
      t[p] = v;
      return true;
    },
    has() {
      return true;
    },
  });
}

// ── WebGL 假上下文 ────────────────────────────────────────────────────────
// 常量：已知的给真实值（引擎会做比较/位运算），未知的按名字哈希成唯一正整数
const GL_NAMED = {
  VERSION: 0x1f02,
  VENDOR: 0x1f00,
  RENDERER: 0x1f01,
  SHADING_LANGUAGE_VERSION: 0x8b8c,
  MAX_TEXTURE_SIZE: 0x0d33,
  MAX_CUBE_MAP_TEXTURE_SIZE: 0x851c,
  MAX_RENDERBUFFER_SIZE: 0x84e8,
  MAX_VERTEX_ATTRIBS: 0x8869,
  MAX_TEXTURE_IMAGE_UNITS: 0x8872,
  MAX_VERTEX_TEXTURE_IMAGE_UNITS: 0x8b4c,
  MAX_COMBINED_TEXTURE_IMAGE_UNITS: 0x8b4d,
  MAX_VARYING_VECTORS: 0x8dfc,
  MAX_FRAGMENT_UNIFORM_VECTORS: 0x8dfd,
  MAX_VERTEX_UNIFORM_VECTORS: 0x8dfb,
  FRAMEBUFFER_COMPLETE: 0x8cd5,
  FRAMEBUFFER: 0x8d40,
  RENDERBUFFER: 0x8d41,
  TEXTURE_2D: 0x0de1,
  TEXTURE_CUBE_MAP: 0x8513,
  RGBA: 0x1908,
  UNSIGNED_BYTE: 0x1401,
  TRIANGLES: 0x0004,
  ARRAY_BUFFER: 0x8892,
  ELEMENT_ARRAY_BUFFER: 0x8893,
  STATIC_DRAW: 0x88e4,
  DYNAMIC_DRAW: 0x88e8,
  DEPTH_TEST: 0x0b71,
  BLEND: 0x0be2,
  NO_ERROR: 0,
};

function makeGl(canvas) {
  const constants = new Map(Object.entries(GL_NAMED));
  const constOf = (name) => {
    if (!constants.has(name)) {
      let h = 0;
      for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
      constants.set(name, 0x8000 + (h % 0x7000));
    }
    return constants.get(name);
  };
  const target = {
    canvas,
    drawingBufferWidth: canvas.width,
    drawingBufferHeight: canvas.height,
    getExtension: () => null,
    getSupportedExtensions: () => [],
    getParameter(pname) {
      if (pname === GL_NAMED.VERSION) return 'WebGL 1.0 (fake)';
      if (pname === GL_NAMED.VENDOR) return 'Fake';
      if (pname === GL_NAMED.RENDERER) return 'FakeFS';
      if (pname === GL_NAMED.SHADING_LANGUAGE_VERSION) return 'WebGL GLSL ES 1.0 (fake)';
      return 4096;
    },
    getShaderParameter: () => true,
    getProgramParameter: () => true,
    getShaderInfoLog: () => '',
    getProgramInfoLog: () => '',
    getError: () => 0,
    isContextLost: () => false,
    checkFramebufferStatus: () => GL_NAMED.FRAMEBUFFER_COMPLETE,
    getShaderPrecisionFormat: () => ({ precision: 23, rangeMin: 127, rangeMax: 127 }),
    getContextAttributes: () => ({
      alpha: true,
      depth: true,
      stencil: true,
      antialias: false,
      premultipliedAlpha: true,
      preserveDrawingBuffer: false,
    }),
    getAttribLocation: () => 0,
    getUniformLocation: () => ({}),
    getUniformBlockIndex: () => 0,
    getActiveUniform: () => ({ name: 'u', size: 1, type: GL_NAMED.RGBA }),
    getActiveAttrib: () => ({ name: 'a', size: 1, type: GL_NAMED.RGBA }),
    getActiveUniforms: () => [],
    getUniformIndices: () => [],
    getInternalformatParameter: () => new Int32Array(4),
    createShader: () => ({}),
    createProgram: () => ({}),
    createBuffer: () => ({}),
    createTexture: () => ({}),
    createFramebuffer: () => ({}),
    createRenderbuffer: () => ({}),
    createVertexArray: () => ({}),
    createSampler: () => ({}),
    createQuery: () => ({}),
  };
  const fnCache = new Map();
  return new Proxy(target, {
    get(t, p) {
      if (p in t) return t[p];
      if (typeof p !== 'string') return undefined;
      // 常量：全大写/下划线且不是普通方法名
      if (/^[A-Z][A-Z0-9_]*$/.test(p)) return constOf(p);
      if (!fnCache.has(p)) fnCache.set(p, noop);
      return fnCache.get(p);
    },
    set(t, p, v) {
      t[p] = v;
      return true;
    },
  });
}

// ── 2D 假上下文 ───────────────────────────────────────────────────────────
function make2d(canvas) {
  const dataProps = {
    canvas,
    fillStyle: '#000',
    strokeStyle: '#000',
    font: '10px sans-serif',
    globalAlpha: 1,
    lineWidth: 1,
    textAlign: 'start',
    textBaseline: 'alphabetic',
    globalCompositeOperation: 'source-over',
    imageSmoothingEnabled: true,
    shadowBlur: 0,
    shadowColor: 'rgba(0,0,0,0)',
  };
  const fns = {
    measureText: (text) => ({
      width: String(text == null ? '' : text).length * 8,
      actualBoundingBoxAscent: 8,
      actualBoundingBoxDescent: 2,
    }),
    getImageData: (x, y, w, h) => ({
      data: new Uint8ClampedArray(Math.max(1, (w | 0) * (h | 0) * 4)),
      width: w | 0,
      height: h | 0,
    }),
    createImageData: (w, h) => ({
      data: new Uint8ClampedArray(Math.max(1, (w | 0) * (h | 0) * 4)),
      width: w | 0,
      height: h | 0,
    }),
    createLinearGradient: () => ({ addColorStop: noop }),
    createRadialGradient: () => ({ addColorStop: noop }),
    createPattern: () => ({}),
    getContextAttributes: () => ({}),
  };
  return new Proxy(dataProps, {
    get(t, p) {
      if (p in fns) return fns[p];
      if (p in t) return t[p];
      if (typeof p !== 'string') return undefined;
      if (!fns[p]) fns[p] = noop;
      return fns[p];
    },
    set(t, p, v) {
      t[p] = v;
      return true;
    },
  });
}

// ── 最小元素 ──────────────────────────────────────────────────────────────
class FakeElement {
  constructor(tagName, doc) {
    this._doc = doc;
    this.tagName = String(tagName).toUpperCase();
    this.nodeName = this.tagName;
    this.nodeType = 1;
    this.children = [];
    this.childNodes = this.children;
    this.parentNode = null;
    this.style = looseObject();
    this.attributes = {};
    this.id = '';
    this.className = '';
    this.innerHTML = '';
    this.textContent = '';
    this.innerHTML = '';
    this.clientWidth = 800;
    this.clientHeight = 600;
    this.offsetWidth = 800;
    this.offsetHeight = 600;
    this.offsetLeft = 0;
    this.offsetTop = 0;
    this.scrollWidth = 800;
    this.scrollHeight = 600;
    this.hidden = false;
    this._listeners = new Map();
    this._value = '';
  }
  get value() {
    return this._value;
  }
  set value(v) {
    this._value = v;
  }
  get ownerDocument() {
    return this._doc;
  }
  get firstChild() {
    return this.children[0] || null;
  }
  get lastChild() {
    return this.children[this.children.length - 1] || null;
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const i = this.parentNode.children.indexOf(this);
    return this.parentNode.children[i + 1] || null;
  }
  appendChild(c) {
    if (c && c.parentNode) {
      const i = c.parentNode.children.indexOf(c);
      if (i >= 0) c.parentNode.children.splice(i, 1);
    }
    if (c) c.parentNode = this;
    this.children.push(c);
    if (c && c.tagName === 'SCRIPT' && c.src) this._doc._onScriptElement(c);
    return c;
  }
  removeChild(c) {
    const i = this.children.indexOf(c);
    if (i >= 0) this.children.splice(i, 1);
    if (c) c.parentNode = null;
    return c;
  }
  insertBefore(c, ref) {
    if (!ref) return this.appendChild(c);
    const i = this.children.indexOf(ref);
    if (i < 0) return this.appendChild(c);
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this;
    this.children.splice(i, 0, c);
    return c;
  }
  replaceChild(c, old) {
    this.insertBefore(c, old);
    this.removeChild(old);
    return old;
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  contains() {
    return false;
  }
  getBoundingClientRect() {
    return {
      left: 0,
      top: 0,
      x: 0,
      y: 0,
      right: this.clientWidth,
      bottom: this.clientHeight,
      width: this.clientWidth,
      height: this.clientHeight,
    };
  }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
    if (k === 'id') this.id = String(v);
    if (k === 'class') this.className = String(v);
    if (k === 'src') this.src = String(v);
  }
  getAttribute(k) {
    if (k in this.attributes) return this.attributes[k];
    if (k === 'id') return this.id || null;
    if (k === 'src' && this.src) return this.src;
    return null;
  }
  hasAttribute(k) {
    return k in this.attributes || (k === 'id' && !!this.id);
  }
  removeAttribute(k) {
    delete this.attributes[k];
  }
  addEventListener(type, cb) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(cb);
  }
  removeEventListener(type, cb) {
    const s = this._listeners.get(type);
    if (s) s.delete(cb);
  }
  dispatchEvent(ev) {
    const s = this._listeners.get(ev.type);
    if (s) for (const cb of [...s]) cb.call(this, ev);
    return true;
  }
  querySelector(sel) {
    if (String(sel).startsWith('#')) {
      return this._doc.getElementById(String(sel).slice(1));
    }
    if (String(sel).includes('canvas')) return this._doc._gameCanvas;
    if (this.children.length) return this.children[0];
    return new FakeElement('div', this._doc);
  }
  querySelectorAll() {
    return [];
  }
  focus() {}
  blur() {}
  click() {}
  getContext() {
    return null;
  }
}

class FakeCanvas extends FakeElement {
  constructor(doc) {
    super('canvas', doc);
    this.width = 800;
    this.height = 600;
    this._gl = null;
    this._2d = null;
  }
  getContext(type) {
    if (type === '2d') {
      if (!this._2d) this._2d = make2d(this);
      return this._2d;
    }
    if (type === 'webgl' || type === 'experimental-webgl' || type === 'webgl2') {
      if (!this._gl) this._gl = makeGl(this);
      return this._gl;
    }
    return null;
  }
  toDataURL() {
    return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  }
}

class FakeImage extends FakeElement {
  constructor(doc) {
    super('img', doc);
    this.width = 2;
    this.height = 2;
    this.naturalWidth = 2;
    this.naturalHeight = 2;
    this.complete = false;
    this.onload = null;
    this.onerror = null;
    this._src = '';
    this.crossOrigin = null;
  }
  get src() {
    return this._src;
  }
  set src(v) {
    this._src = String(v);
    this.complete = true;
    // 异步触发 onload（与浏览器一致）；真资源尺寸后续可从 cache 解析，先给 2x2
    setTimeout(() => {
      if (typeof this.onload === 'function') this.onload();
      this.dispatchEvent({ type: 'load', target: this });
    }, 0);
  }
  decode() {
    return Promise.resolve();
  }
  removeAttribute() {}
}

export function createDom({
  cacheDir,
  baseUrl,
  onScriptElement,
  log = noop,
  allowNetwork = false,
}) {
  // URL → cache 相对路径（同源 /webgame/ 下才映射）
  const base = new URL(baseUrl.endsWith('/') ? baseUrl : baseUrl + '/');
  const cacheRoot = resolve(cacheDir);
  function cachePathOf(url) {
    try {
      const u = new URL(url, base);
      let rel;
      if (u.origin === base.origin) {
        rel = decodeURIComponent(u.pathname);
        if (rel.startsWith('/webgame/')) rel = rel.slice('/webgame/'.length);
        else rel = rel.replace(/^\//, '');
        var abs = normalize(join(cacheRoot, rel));
        if (!abs.startsWith(cacheRoot + sep) && abs !== cacheRoot) return null;
        return abs;
      }
      // 跨域只放行游戏自家静态资源域（CDN / 区服接口），BI/客服等埋点域不碰
      if (!/\.rivergame\.net$/i.test(u.hostname) || /^bi-|bi-tracker/i.test(u.hostname))
        return null;
      // 只缓存静态资源文件；接口类 URL（serverList / frontconfigget 等无扩展名）每次实时请求、不落盘
      if (!/\.(json|txt|cfg|zip|png|jpe?g|webp|mp3|ogg|wav|plist|atlas|fnt)$/i.test(u.pathname))
        return null;
      rel = join('_remote', u.hostname, decodeURIComponent(u.pathname));
      abs = normalize(join(cacheRoot, rel));
      if (!abs.startsWith(cacheRoot + sep)) return null;
      return abs;
    } catch {
      return null;
    }
  }

  /** 该 URL 是否允许壳回源（同源或游戏自家域，排除埋点域） */
  function isFetchableUrl(url) {
    try {
      const u = new URL(url, base);
      if (u.origin === base.origin) return true;
      return /\.rivergame\.net$/i.test(u.hostname) && !/^bi-|bi-tracker/i.test(u.hostname);
    } catch {
      return false;
    }
  }

  const doc = new FakeElement('document', null);
  doc.nodeType = 9;
  doc.visibilityState = 'visible';
  doc.hidden = false;
  doc.webkitHidden = false;
  doc.webkitVisibilityState = 'visible';
  doc._visibility = 'visible';
  doc.readyState = 'complete';
  doc.URL = base.href;
  doc.documentURI = base.href;
  doc.domain = base.hostname;
  doc.referrer = '';
  doc.cookie = '';
  doc.title = '口袋奇兵H5 | TopWar';
  doc.compatMode = 'CSS1Compat';
  doc.characterSet = 'UTF-8';
  doc.charset = 'UTF-8';
  doc.currentScript = null;
  doc.defaultView = null;
  doc._doc = doc;

  const gameCanvas = new FakeCanvas(doc);
  gameCanvas.id = 'GameCanvas';
  doc._gameCanvas = gameCanvas;
  const canvasWrap = new FakeElement('div', doc);
  canvasWrap.id = 'GameDiv';
  canvasWrap.appendChild(gameCanvas);
  const splash = new FakeElement('div', doc);
  splash.id = 'splash';
  const bar = new FakeElement('span', doc);
  splash.appendChild(bar);
  const body = new FakeElement('body', doc);
  body.appendChild(canvasWrap);
  body.appendChild(splash);
  const documentElement = new FakeElement('html', doc);
  documentElement.appendChild(body);
  doc.body = body;
  doc.documentElement = documentElement;
  doc.head = new FakeElement('head', doc);

  doc.createElement = (tag) => {
    const t = String(tag).toLowerCase();
    if (t === 'canvas') return new FakeCanvas(doc);
    if (t === 'img') return new FakeImage(doc);
    if (t === 'script') return new FakeElement('script', doc);
    return new FakeElement(t, doc);
  };
  doc.createElementNS = (ns, tag) => doc.createElement(tag);
  doc.createTextNode = (text) => {
    const n = new FakeElement('#text', doc);
    n.nodeType = 3;
    n.textContent = String(text);
    return n;
  };
  doc.getElementById = (id) => {
    if (id === 'GameCanvas') return gameCanvas;
    const all = [splash, bar, canvasWrap, body, documentElement, doc.head];
    return all.find((e) => e.id === id) || null;
  };
  doc.getElementsByTagName = (tag) => {
    const t = String(tag).toUpperCase();
    if (t === 'CANVAS') return [gameCanvas];
    if (t === 'HEAD') return [doc.head];
    if (t === 'BODY') return [body];
    return [];
  };
  doc.querySelector = (sel) => {
    const s = String(sel);
    if (s.startsWith('#')) return doc.getElementById(s.slice(1));
    if (s.includes('canvas')) return gameCanvas;
    return null;
  };
  doc.querySelectorAll = (sel) => {
    const one = doc.querySelector(sel);
    return one ? [one] : [];
  };
  doc._onScriptElement = (el) => {
    if (typeof onScriptElement === 'function') onScriptElement(el);
  };
  doc.addEventListener = (type, cb) => {};
  doc.removeEventListener = () => {};

  class XMLHttpRequest {
    constructor() {
      this.readyState = 0;
      this.status = 0;
      this.statusText = '';
      this.responseText = '';
      this.response = null;
      this.responseType = '';
      this.responseURL = '';
      this.withCredentials = false;
      this.onreadystatechange = null;
      this.onload = null;
      this.onerror = null;
      this.onprogress = null;
      this.ontimeout = null;
      this.onabort = null;
      this._listeners = new Map();
      this._headers = {};
      this._aborted = false;
    }
    addEventListener(type, cb) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(cb);
    }
    removeEventListener(type, cb) {
      const s = this._listeners.get(type);
      if (s) s.delete(cb);
    }
    _emit(type) {
      const ev = { type, target: this, currentTarget: this };
      const handler = this['on' + type];
      if (typeof handler === 'function') {
        try {
          handler.call(this, ev);
        } catch (e) {
          log('xhr handler error', e);
        }
      }
      const s = this._listeners.get(type);
      if (s) for (const cb of [...s]) cb.call(this, ev);
    }
    open(method, url, async = true) {
      this._method = method;
      this._url = String(url);
      this._async = async !== false;
      this.readyState = 1;
    }
    setRequestHeader(k, v) {
      this._headers[k] = v;
    }
    getResponseHeader(k) {
      return k && k.toLowerCase() === 'content-type' ? 'application/json' : null;
    }
    getAllResponseHeaders() {
      return '';
    }
    overrideMimeType() {}
    abort() {
      this._aborted = true;
      this.readyState = 0;
      this._emit('abort');
    }
    send(body) {
      this._body = body;
      if (body && typeof body === 'string' && /logstores\/client\/track/.test(this._url)) {
        log('xhr error-report body:', body.slice(0, 1200));
      }
      const finish = async () => {
        if (this._aborted) return;
        const fullUrl = new URL(this._url, base).href;
        const abs = cachePathOf(this._url);
        const type = (this.responseType || '').toLowerCase();
        const method = String(this._method || 'GET').toUpperCase();
        let ok = false;
        let netStatus = 0;
        let netStatusText = '';
        try {
          let buf = abs && existsSync(abs) ? readFileSync(abs) : null;
          // 未落盘的静态资源 + 接口 URL（cachePathOf 返回 null）都走实时回源；跨域埋点域 isFetchableUrl=false 跳过
          if (!buf && allowNetwork && this._async && isFetchableUrl(fullUrl)) {
            log('xhr net ' + method + ':', this._url);
            try {
              const init = { method, headers: this._headers || {} };
              if (method !== 'GET' && method !== 'HEAD' && this._body != null) {
                init.body = typeof this._body === 'string' ? this._body : Buffer.from(this._body);
              }
              const res = await fetch(fullUrl, init);
              if (res.ok) {
                buf = Buffer.from(await res.arrayBuffer());
                if (abs) {
                  mkdirSync(dirname(abs), { recursive: true });
                  writeFileSync(abs, buf);
                }
              } else {
                netStatus = res.status;
                netStatusText = res.statusText;
                log('xhr net ' + res.status + ':', this._url);
              }
            } catch (e) {
              log('xhr net error:', this._url, e && e.message);
            }
            if (this._aborted) return;
          }
          if (buf) {
            if (globalThis.__domDebug) {
              log(
                'xhr done type=' +
                  type +
                  ' len=' +
                  (buf.length || 0) +
                  ' hasBuf=' +
                  !!(buf && buf.buffer) +
                  ' bufSlice=' +
                  typeof (buf.buffer && buf.buffer.slice) +
                  ' u8slice=' +
                  typeof buf.slice,
              );
            }
            this.status = 200;
            this.statusText = 'OK';
            this.responseURL = fullUrl;
            if (type === 'arraybuffer') {
              this.response = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
            } else if (type === 'blob') {
              this.response = new Blob([buf]);
            } else {
              this.responseText = buf.toString('utf8');
              this.response = this.responseText;
            }
            ok = true;
          } else if (netStatus) {
            this.status = netStatus;
            this.statusText = netStatusText;
            this.responseText = '';
            this.response = type === 'arraybuffer' ? new ArrayBuffer(0) : '';
            ok = netStatus >= 200 && netStatus < 300;
          } else {
            this.status = 404;
            this.statusText = 'Not Found';
            this.responseText = '';
            this.response = type === 'arraybuffer' ? new ArrayBuffer(0) : '';
            if (!allowNetwork) log('xhr 404 (not cached):', this._url);
            else if (!isFetchableUrl(fullUrl)) log('xhr 404 (blocked url):', this._url);
          }
        } catch (e) {
          this.status = 0;
          this.statusText = '';
          log('xhr read error:', this._url, e && e.message);
        }
        this.readyState = 4;
        this._emit('readystatechange');
        this._emit(ok ? 'load' : 'error');
        this._emit('loadend');
      };
      if (this._async) setTimeout(finish, 0);
      else finish();
    }
  }

  return {
    document: doc,
    gameCanvas,
    XMLHttpRequest,
    FakeElement,
    FakeCanvas,
    FakeImage,
    cachePathOf,
    base,
  };
}
