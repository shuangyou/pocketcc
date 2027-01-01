// shell-lab 账号目录与持久化存储适配层
// 每账号独立目录：accounts/<alias>/{cred.json, meta.json, storage.json, logs/}
// - 凭证解析/归一/合并复用 extension/src/core/accounts-io.js（单一来源）
// - 游戏 localStorage 与 pocketcc bridge 存储（配置/数据 blob）同落 storage.json
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeRecords, parseImport } from '../../../extension/src/core/accounts-io.js';
import { CRED_SCHEMA } from '../../../extension/src/core/constants.js';

const HERE = dirname(fileURLToPath(import.meta.url));
/** 默认账号根目录：shell-lab/accounts（已 gitignore） */
export const DEFAULT_ACCOUNTS_DIR = resolve(HERE, '..', '..', 'accounts');
const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

/** 校验账号别名（同时作为目录名） */
export function validateAlias(alias) {
  const s = String(alias == null ? '' : alias).trim();
  if (!ALIAS_RE.test(s)) {
    throw new Error(`账号别名不合法：${JSON.stringify(alias)}（仅允许字母/数字/_-，1-32 位）`);
  }
  return s;
}

/** 兼容旧壳导出字段：qqCode → 扩展字段 webgameqqCode */
export function adaptLegacyCred(raw) {
  const fix = (o) => {
    if (!o || typeof o !== 'object') return o;
    if (!o.webgameqqCode && o.qqCode) return { ...o, webgameqqCode: o.qqCode };
    return o;
  };
  if (raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object') {
    const entries = {};
    for (const [k, v] of Object.entries(raw.entries)) entries[k] = fix(v);
    return { ...raw, entries };
  }
  return fix(raw);
}

/**
 * 解析凭证文件文本（扩展 v2 / 单记录 / 旧壳记录 / 裸 token JSON），归一为 accounts-io 文档。
 * @param {string} text 文件内容
 * @returns {{parsed: object, records: object[], doc: {v:number, entries:Record<string,object>}}}
 */
export function parseCredText(text) {
  let raw;
  try {
    raw = JSON.parse(
      String(text || '')
        .replace(/^\uFEFF/, '')
        .trim(),
    );
  } catch (e) {
    throw new Error('凭证文件不是合法 JSON：' + ((e && e.message) || e), { cause: e });
  }
  let parsed;
  try {
    parsed = parseImport(JSON.stringify(adaptLegacyCred(raw)));
  } catch (e) {
    throw new Error('凭证文件格式无法识别：' + ((e && e.message) || e), { cause: e });
  }
  const records = parsed.records || [];
  const doc = { v: CRED_SCHEMA, entries: {} };
  for (const rec of records) doc.entries[rec.uid] = rec;
  return { parsed, records, doc };
}

/**
 * 打开/创建一个账号目录的存储句柄（不自动创建磁盘目录，首次写入时创建）。
 * @param {{rootDir?: string, alias: string}} o
 */
export function createAccountStore(o) {
  const alias = validateAlias(o && o.alias);
  const rootDir = resolve((o && o.rootDir) || DEFAULT_ACCOUNTS_DIR);
  const dir = join(rootDir, alias);
  const credPath = join(dir, 'cred.json');
  const metaPath = join(dir, 'meta.json');
  const storagePath = join(dir, 'storage.json');
  const logsDir = join(dir, 'logs');

  function ensureDir() {
    mkdirSync(dir, { recursive: true });
    mkdirSync(logsDir, { recursive: true });
  }

  /** @type {{localStorage: Record<string,string>, bridge: Record<string,any>}} */
  const storage = (() => {
    let obj = null;
    try {
      if (existsSync(storagePath)) obj = JSON.parse(readFileSync(storagePath, 'utf8'));
    } catch (e) {
      console.log('[account] storage.json 读取失败，本次按空存储启动:', e && e.message);
    }
    return {
      localStorage:
        obj && obj.localStorage && typeof obj.localStorage === 'object' ? obj.localStorage : {},
      bridge: obj && obj.bridge && typeof obj.bridge === 'object' ? obj.bridge : {},
    };
  })();

  let dirty = false;
  /** @type {ReturnType<typeof setTimeout>|null} */
  let saveTimer = null;

  function saveStorageNow() {
    ensureDir();
    const doc = {
      v: 1,
      alias,
      localStorage: storage.localStorage,
      bridge: storage.bridge,
      updatedAt: Date.now(),
    };
    writeFileSync(storagePath, JSON.stringify(doc, null, 2), 'utf8');
    dirty = false;
  }
  function scheduleSave() {
    dirty = true;
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      if (!dirty) return;
      try {
        saveStorageNow();
      } catch (e) {
        console.log('[account] storage.json 落盘失败:', e && e.message);
      }
    }, 1000);
    if (saveTimer && typeof saveTimer.unref === 'function') saveTimer.unref();
  }

  return {
    alias,
    dir,
    credPath,
    metaPath,
    storagePath,
    logsDir,
    ensureDir,
    /** @returns {{v:number, entries:Record<string,object>}} */
    loadCredDoc() {
      if (!existsSync(credPath)) return { v: CRED_SCHEMA, entries: {} };
      try {
        return parseCredText(readFileSync(credPath, 'utf8')).doc;
      } catch (e) {
        console.log('[account] cred.json 解析失败:', e && e.message);
        return { v: CRED_SCHEMA, entries: {} };
      }
    },
    saveCredDoc(doc) {
      ensureDir();
      const out = { v: CRED_SCHEMA, entries: (doc && doc.entries) || {} };
      writeFileSync(credPath, JSON.stringify(out, null, 2), 'utf8');
    },
    /** 把导入记录合并进账号库并落盘 */
    mergeRecordsIntoCred(records, now) {
      const doc = this.loadCredDoc();
      const r = mergeRecords(doc, records, now);
      this.saveCredDoc(r.doc);
      return r;
    },
    readMeta() {
      try {
        if (existsSync(metaPath)) return JSON.parse(readFileSync(metaPath, 'utf8'));
      } catch (e) {}
      return { alias };
    },
    updateMeta(patch) {
      ensureDir();
      const now = Date.now();
      const prev = this.readMeta();
      const meta = { ...prev, ...(patch || {}), alias, updatedAt: now };
      if (!meta.createdAt) meta.createdAt = now;
      writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');
      return meta;
    },
    /** 游戏 localStorage 快照（对象） */
    loadLocalStorage() {
      return Object.assign({}, storage.localStorage);
    },
    /** 持久化游戏 localStorage（延迟 1s 落盘，与 bridge 存储合并写 storage.json） */
    setLocalStorage(snapshot) {
      storage.localStorage = Object.assign({}, snapshot || {});
      scheduleSave();
    },
    /** 立即同步落盘 localStorage（退出/定时兜底） */
    flushLocalStorage(snapshot) {
      storage.localStorage = Object.assign({}, snapshot || {});
      dirty = true;
      saveStorageNow();
    },
    /** bridge 存储读取：返回 JSON 字符串或 undefined（跨 realm 安全） */
    bridgeGetRaw(key) {
      if (!Object.prototype.hasOwnProperty.call(storage.bridge, key)) return undefined;
      return JSON.stringify(storage.bridge[key]);
    },
    /** bridge 存储写入：json 为 JSON 字符串 */
    bridgeSetRaw(key, json) {
      try {
        storage.bridge[key] = JSON.parse(json);
      } catch (e) {
        storage.bridge[key] = json;
      }
      scheduleSave();
      return true;
    },
    bridgeRemoveRaw(key) {
      if (Object.prototype.hasOwnProperty.call(storage.bridge, key)) {
        delete storage.bridge[key];
        scheduleSave();
      }
      return true;
    },
    /** 立即落盘未保存的 storage（bridge + localStorage） */
    flush() {
      if (dirty) saveStorageNow();
    },
    /** 只读摘要（不暴露凭证/token） */
    summary() {
      const meta = this.readMeta();
      const doc = this.loadCredDoc();
      const rec = doc.entries[meta.uid] || Object.values(doc.entries)[0] || null;
      return {
        alias,
        dir,
        uid: meta.uid || (rec && rec.uid) || '',
        name: meta.name || (rec && rec.name) || '',
        serverId: meta.serverId || (rec && rec.serverId) || 0,
        platform: meta.platform || (rec && rec.platform) || '',
        accounts: Object.keys(doc.entries).length,
        localStorageKeys: Object.keys(storage.localStorage).length,
        bridgeKeys: Object.keys(storage.bridge).length,
        updatedAt: meta.updatedAt || 0,
      };
    },
  };
}

/** 列出账号根目录下的全部账号摘要 */
export function listAccounts(rootDir = DEFAULT_ACCOUNTS_DIR) {
  const root = resolve(rootDir);
  if (!existsSync(root)) return [];
  const out = [];
  for (const ent of readdirSync(root)) {
    const p = join(root, ent);
    try {
      if (!statSync(p).isDirectory()) continue;
    } catch (e) {
      continue;
    }
    try {
      const store = createAccountStore({ rootDir: root, alias: ent });
      out.push(store.summary());
    } catch (e) {
      // 非合法账号目录名，跳过
    }
  }
  return out.sort((a, b) => a.alias.localeCompare(b.alias));
}
