// shell-lab 沙箱协议层入口（esbuild 打包后在 vm 沙箱内 IIFE 执行）
// 直接复用 extension 的 core/net.js + bus.js + reactor.js + activity-hub，不另写一套。
import { netApi } from '../../extension/src/core/net.js';
import { bus, EVT } from '../../extension/src/core/bus.js';
import { reactor } from '../../extension/src/core/reactor.js';
import { eventApi } from '../../extension/src/core/event.js';
import { game } from '../../extension/src/core/game.js';
import { activityHub } from '../../extension/src/core/activity-hub.js';
import { createLog } from '../../extension/src/core/log.js';
import { NS, STORAGE_ROOT } from '../../extension/src/core/constants.js';
import { setNamespace, getNamespace } from '../../extension/src/core/storage.js';
import { worldState } from '../../extension/src/core/world/state.js';
import { l10n, kvk, gameData } from '../../extension/src/core/game-api.js';
import {
  applyFeature,
  configs,
  features,
  findFeature,
  loadAllConfigs,
  startFeatures,
} from '../../extension/src/core/registry.js';
import { getUid, startPlayerWatch } from '../../extension/src/core/player.js';
import { MENU, menuForHost } from '../../extension/src/core/menu.js';
// 真实 feat：走扩展的共享装配清单（与 remote.entry.js 同一份 import 顺序，新增 feat 自动进沙箱）
import '../../extension/src/features.entry.js';

const root = typeof window !== 'undefined' ? window : globalThis;
const log = createLog('PCC-LAB');

// ── 壳内存储桥：替代扩展 ISOLATED 世界的 bridge.js ──
// 账号模式下宿主注入 __pccBridgeGet/Set/Remove（JSON 字符串跨 realm），持久化到 accounts/<别名>/storage.json；
// 未注入（单文件/测试模式）退回内存 Map。消息协议与扩展 bridge.js 同形。
const memStore = new Map();
const bridgeStats = { get: 0, set: 0, remove: 0, replies: 0, lastKey: null };
window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  const msg = event.data;
  if (!msg || msg.__ns !== NS || msg.dir !== 'main->bridge') return;
  // 抓包/日志上送：与扩展 bridge.js 同 op，转发给宿主 dashcam 发送器（extension/core/dashcam-forward.js）
  if (msg.op === 'dashcam-flush' || msg.op === 'dashcam-log-flush') {
    const hostFlush = root.__pccDashcamFlush;
    if (typeof hostFlush === 'function') {
      try {
        hostFlush(msg);
      } catch (e) {
        console.warn('[PCC-LAB] dashcam flush forward failed:', (e && e.message) || e);
      }
    }
    return; // fire-and-forget：扩展 bridge 对这两个 op 不回 main
  }
  let result;
  let error;
  try {
    if (msg.op === 'get') {
      if (typeof root.__pccBridgeGet === 'function') {
        const raw = root.__pccBridgeGet(msg.key);
        result = raw === undefined ? undefined : JSON.parse(raw);
      } else {
        result = memStore.has(msg.key) ? memStore.get(msg.key) : undefined;
      }
    } else if (msg.op === 'set') {
      if (typeof root.__pccBridgeSet === 'function') {
        root.__pccBridgeSet(msg.key, JSON.stringify(msg.value === undefined ? null : msg.value));
      } else {
        memStore.set(msg.key, msg.value);
      }
    } else if (msg.op === 'remove') {
      if (typeof root.__pccBridgeRemove === 'function') root.__pccBridgeRemove(msg.key);
      else memStore.delete(msg.key);
    } else if (msg.op === 'cred-refresh') {
      // 扩展 auto-login 的 token 轮换回写：交给宿主统一落盘入口（accounts-io 归一 + 凭证文件写回）
      const hostRefresh = root.__pccRefreshCredential;
      result = typeof hostRefresh === 'function' ? hostRefresh(msg.token, msg.qqCode) : undefined;
    }
    if (msg.op === 'get' || msg.op === 'set' || msg.op === 'remove') {
      bridgeStats[msg.op] = (bridgeStats[msg.op] || 0) + 1;
    }
    bridgeStats.lastKey = msg.key || null;
    bridgeStats.replies++;
  } catch (e) {
    error = String((e && e.message) || e);
  }
  const reply = { __ns: NS, dir: 'bridge->main', id: msg.id, result };
  if (error) reply.error = error;
  window.postMessage(reply, '*');
});

root.pocketcc = root.pocketcc || {};
root.pocketcc.net = netApi;
root.pocketcc.bus = bus;
root.pocketcc.reactor = reactor;
root.pocketcc.event = eventApi;
root.pocketcc.game = game;
root.pocketcc.activityHub = activityHub;

// ── 功能配置面板视图快照（给浏览器端复用 core/ui 面板用） ──
// 扩展的 spec.fields 里大量 getter/函数依赖实例侧游戏数据；浏览器端无游戏运行时，
// 由实例对当前配置求值后输出可序列化视图（getter 展开、已知回调求值进 __computed），浏览器仅按快照渲染。
function jsonSafe(v, stack) {
  const seen = stack || new Set();
  if (v === null || typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean')
    return v;
  if (typeof v === 'undefined' || typeof v === 'function' || typeof v === 'symbol')
    return undefined;
  if (typeof v === 'bigint') return String(v);
  if (typeof v !== 'object') return String(v);
  if (seen.has(v)) return null;
  seen.add(v);
  let out;
  if (Array.isArray(v)) {
    out = v.map((x) => {
      const y = jsonSafe(x, seen);
      return y === undefined ? null : y;
    });
  } else {
    out = {};
    for (const k of Object.keys(v)) {
      const y = jsonSafe(v[k], seen);
      if (y !== undefined) out[k] = y;
    }
  }
  seen.delete(v);
  return out;
}

function tryCall(fn, args, fallback) {
  try {
    return fn.apply(null, args || []);
  } catch (e) {
    return fallback;
  }
}

/** 把字段描述符展开成可序列化视图；函数属性名记入 __fns，已知回调按当前 cfg 求值进 __computed */
function serializeFieldView(fd, cfg, fid) {
  const out = {};
  const computed = {};
  const fns = [];
  for (const name of Object.getOwnPropertyNames(fd)) {
    let val;
    try {
      val = fd[name];
    } catch (e) {
      continue;
    }
    if (typeof val === 'function') {
      fns.push(name);
      if (name === 'secCollapsible' || name === 'secCollapsed') {
        computed[name] = !!tryCall(val, [cfg], false);
      } else if (name === 'secSummary') {
        computed[name] = String(tryCall(val, [cfg, fid], '') || '');
      } else if (name === 'showIf') {
        computed.showIf = !!tryCall(val, [cfg], true);
      } else if (
        name === 'options' ||
        name === 'levelOptions' ||
        name === 'maxStar' ||
        name === 'all'
      ) {
        computed[name] = jsonSafe(tryCall(val, [cfg], null));
      } else if (name === 'get') {
        computed.get = jsonSafe(tryCall(val, [cfg], null));
      }
      continue;
    }
    const safe = jsonSafe(val);
    if (safe !== undefined) out[name] = safe;
  }
  if (fns.length) out.__fns = fns;
  const catalog = Array.isArray(out.catalog) ? out.catalog : [];
  if (catalog.length && fns.includes('todayText') && typeof fd.todayText === 'function') {
    const map = {};
    for (const row of catalog) {
      if (!row || row.key == null) continue;
      map[row.key] = String(tryCall(fd.todayText, [row.key], '') || '');
    }
    computed.todayText = map;
  }
  if (catalog.length && fns.includes('levelBounds') && typeof fd.levelBounds === 'function') {
    const map = {};
    for (const row of catalog) {
      if (!row || row.key == null) continue;
      map[row.key] = jsonSafe(tryCall(fd.levelBounds, [row], null));
    }
    computed.levelBounds = map;
  }
  if (Object.keys(computed).length) out.__computed = computed;
  return out;
}

/** 只读协议 feat 的运行态（供宿主探针读取/驱动） */
const lab = {
  result: null,
  scanResult: null,
  reqEvents: [],
  respEvents: [],
  errors: [],
  snapshots: [],
  /** 注册只读 feat 并启用（reactor → run → activityHub.attach/watch → 841） */
  start() {
    reactor.register({
      id: 'lab-readonly-scan',
      label: 'LAB 841 只读扫描',
      storageKey: 'lab.readonlyScan',
      defaults: { enabled: true },
      toModuleCfg: (c) => ({ enabled: !!(c && c.enabled) }),
      install: () => true,
      run: (ctx) => {
        log.info('lab feat run: attach activityHub + watch + scan');
        // 先挂 req/resp 观察，再 attach（attach 首次即触发一次 841，晚挂会漏掉 req 事件）
        lab.unsubReq = netApi.onReq(841, (e) => {
          lab.reqEvents.push({
            cmd: e.cmd,
            key: e.key,
            dataIsEmptyObj:
              !!e.data && typeof e.data === 'object' && Object.keys(e.data).length === 0,
            ts: e.ts,
          });
        });
        ctx.on.resp(841, (ev) => {
          const data = typeof ev.data === 'string' ? null : ev.data;
          const rec = {
            cmd: ev.cmd,
            status: ev.status,
            reqTime: ev.reqTime,
            topKeys: data && typeof data === 'object' ? Object.keys(data).slice(0, 8) : null,
            alistLen: data && Array.isArray(data.alist) ? data.alist.length : null,
          };
          lab.respEvents.push(rec);
          log.info('841 resp captured: status=%s alistLen=%s', rec.status, rec.alistLen);
        });
        lab.detach = activityHub.attach({ label: 'lab-readonly', scanIntervalMs: 0 });
        lab.unwatch = activityHub.watch(
          () => true,
          (a) => {
            // 记录推送/合并事件（10904/10912 也会走这里）
            if (lab.snapshots.length < 40) {
              lab.snapshots.push({
                id: a && a.id != null ? a.id : a && a.aid,
                type: a && a.type,
                ui: a && a.showUiType,
                ts: Date.now(),
              });
            }
          },
          { label: 'lab-readonly' },
        );
        // 主动发起一次权威全量扫描（只读；attach 后 2s 内会被 841 节流忽略，作为兜底）
        activityHub.scan().then(
          (ok) => {
            const list = activityHub.list();
            if (!lab.scanResult) {
              lab.scanResult = {
                scanOk: ok,
                listLen: list.length,
                sample: list.slice(0, 3).map((a) => ({ id: a.id, type: a.type, ui: a.showUiType })),
                uiTypes: Array.from(new Set(list.map((a) => a.showUiType).filter(Boolean))).slice(
                  0,
                  12,
                ),
              };
            }
            log.info('activityHub.scan() -> %s; activities=%d', ok, list.length);
          },
          (err) => {
            lab.errors.push(String((err && err.message) || err));
            log.warn('activityHub.scan() threw: %s', (err && err.message) || err);
          },
        );
      },
      pause: () => {
        if (lab.unwatch) lab.unwatch();
        if (lab.detach) lab.detach();
        if (lab.unsubReq) lab.unsubReq();
        lab.unwatch = lab.detach = lab.unsubReq = null;
      },
    });
    reactor.setConfig('lab-readonly-scan', { enabled: true });
    return {
      registered: reactor.list().some((s) => s.id === 'lab-readonly-scan'),
      running: reactor.isRunning('lab-readonly-scan'),
    };
  },
  /** 设置存储命名空间（等价 player.js 登录就绪后调用） */
  setupStorage(uid) {
    if (!uid) return { ns: null };
    const want = `${STORAGE_ROOT}.u${uid}.`;
    if (getNamespace() === want) return { ns: want, already: true };
    setNamespace(want);
    return { ns: getNamespace() };
  },
  /** 探测：worldState 归一层 + autoHunt 可见目录（只读，不启 feat） */
  inspect() {
    const spec = reactor.list().find((s) => s.id === 'autoHunt');
    let ws = null;
    try {
      worldState.refresh(); // 扩展里由 scene-watcher 周期刷新；沙箱手动刷一次拿最新场景/跨服信号
      ws = {
        kind: worldState.kind(),
        place: worldState.place(),
        mapKind: worldState.mapKind(),
        crossMap: worldState.crossMap(),
      };
    } catch (e) {
      ws = { err: (e && e.message) || String(e) };
    }
    let catalog = null;
    if (spec && Array.isArray(spec.fields)) {
      try {
        const f = spec.fields.find((x) => x.key === 'huntlist');
        catalog =
          f && f.catalog
            ? f.catalog.map((r) => ({
                key: r.key,
                label: r.label,
                groupType: r.groupType,
                pointType: r.pointType,
                map: r.map,
                levelMode: r.levelMode,
                modes: (r.modes || []).map((m) => m.value),
                defaultMode: r.defaultMode,
              }))
            : null;
      } catch (e) {
        catalog = { err: (e && e.message) || String(e) };
      }
    }
    return {
      registeredIds: reactor.list().map((s) => s.id),
      hasAutoHunt: !!spec,
      worldState: ws,
      snapshot: (() => {
        try {
          return worldState.current();
        } catch (e) {
          return { err: String(e && e.message) };
        }
      })(),
      game: (() => {
        const out = {};
        try {
          out.level = gameData.level();
        } catch (e) {
          out.levelErr = String(e && e.message);
        }
        try {
          out.mg9201 = l10n.tableRow('MONSTER_GROUP', 9201);
        } catch (e) {
          out.mg9201Err = String(e && e.message);
        }
        try {
          out.autoHuntRows = (l10n.tableRows('auto_hunt') || []).length;
        } catch (e) {
          out.autoHuntErr = String(e && e.message);
        }
        try {
          out.isKvk = kvk.isKVK();
        } catch (e) {
          out.isKvkErr = String(e && e.message);
        }
        try {
          out.showKvk = kvk.dataConfigValue(130137);
        } catch (e) {
          out.showKvkErr = String(e && e.message);
        }
        try {
          out.starConfig = (kvk.starConfig() || []).slice(0, 8);
        } catch (e) {
          out.starErr = String(e && e.message);
        }
        try {
          out.energy = gameData.energy(1);
        } catch (e) {
          out.energyErr = String(e && e.message);
        }
        return out;
      })(),
      catalog,
      namespace: getNamespace(),
    };
  },
  /** 诊断：体力镜像/存储桥计数/autoHunt 运行态 */
  huntDiag() {
    const out = {
      ns: getNamespace(),
      bridgeStats: Object.assign({}, bridgeStats),
      running: reactor.isRunning('autoHunt'),
    };
    try {
      out.energy = gameData.energy(1);
    } catch (e) {
      out.energyErr = String(e && e.message);
    }
    try {
      out.level = gameData.level();
    } catch (e) {
      out.levelErr = String(e && e.message);
    }
    try {
      worldState.refresh();
      out.worldState = {
        kind: worldState.kind(),
        place: worldState.place(),
        mapKind: worldState.mapKind(),
      };
    } catch (e) {
      out.wsErr = String(e && e.message);
    }
    try {
      out.daily = memStore.get(`${getNamespace()}pocketcc.data.autoHunt.daily`);
    } catch (e) {}
    return out;
  },
  /** 启用真实 autoHunt（写类 feat）：panelCfg 用面板原始形态，内部走 spec.toModuleCfg 归一 */
  startHunt(panelCfg) {
    const spec = reactor.list().find((s) => s.id === 'autoHunt');
    if (!spec) throw new Error('autoHunt spec not registered');
    const runtime = spec.toModuleCfg(panelCfg);
    const cfg = Object.assign({ enabled: true }, runtime);
    reactor.setConfig('autoHunt', cfg);
    return {
      running: reactor.isRunning('autoHunt'),
      cfgSummary: {
        minStamina: cfg.minStamina,
        autoRefill: cfg.autoRefill,
        presets: cfg.presets,
        segsOn: cfg.segs
          .filter((s) => s.on)
          .map((s) => ({
            key: s.key,
            mode: s.mode,
            count: s.count,
            groupType: s.groupType,
            pointType: s.pointType,
          })),
      },
    };
  },
  stopHunt() {
    reactor.setConfig('autoHunt', { enabled: false });
    return { running: reactor.isRunning('autoHunt') };
  },
  /** 实例运行态快照（control API 用）：场景/世界态/各 feat 运行态 */
  runtimeStatus() {
    const out = {
      ns: getNamespace(),
      playerUid: getUid(),
      scene: null,
      worldState: null,
      features: {},
      bridgeStats: Object.assign({}, bridgeStats),
    };
    try {
      const sc = root.cc && root.cc.director && root.cc.director.getScene();
      out.scene = (sc && sc.name) || null;
    } catch (e) {
      out.sceneErr = String((e && e.message) || e);
    }
    try {
      worldState.refresh();
      out.worldState = {
        kind: worldState.kind(),
        place: worldState.place(),
        mapKind: worldState.mapKind(),
        crossMap: worldState.crossMap(),
      };
    } catch (e) {
      out.worldStateErr = String((e && e.message) || e);
    }
    try {
      out.energy = gameData.energy(1);
    } catch (e) {}
    for (const s of reactor.list()) {
      out.features[s.id] = { label: s.label || s.id, running: !!reactor.isRunning(s.id) };
    }
    return out;
  },
  /** 远程推配置：cfg 为扩展 registry 已归一化的运行时配置（与 reactor.setConfig 契约一致） */
  setFeatConfig(id, cfg) {
    const spec = reactor.list().find((s) => s.id === id);
    if (!spec) return { ok: false, error: 'unknown feature id: ' + id };
    try {
      reactor.setConfig(id, cfg || {});
      return { ok: true, id, running: !!reactor.isRunning(id) };
    } catch (e) {
      return { ok: false, id, error: String((e && e.message) || e) };
    }
  },
  featureIds() {
    return reactor.list().map((s) => s.id);
  },
  /** 远程面板推来的面板配置（原始 configs[id] 形态）：用扩展真实 spec 归一后 applyFeature */
  applyPanelConfig(id, panelCfg) {
    const f = findFeature(id);
    if (!f) return { ok: false, error: 'unknown feature id: ' + id };
    try {
      const c = configs[id] || (configs[id] = {});
      for (const k of Object.keys(c)) delete c[k];
      Object.assign(c, panelCfg || {});
      applyFeature(f);
      return { ok: true, id, running: !!reactor.isRunning(id), internal: !!f.internal };
    } catch (e) {
      return { ok: false, id, error: String((e && e.message) || e) };
    }
  },
  /** 按已持久化配置启动功能（扩展 startFeatures 同一路径；dashcam/keepAlive 等 internal 一并 apply） */
  async startConfiguredFeatures() {
    await loadAllConfigs({ preLogin: false });
    startFeatures();
    const enabled = Object.keys(configs).filter((id) => configs[id] && configs[id].enabled);
    return {
      ok: true,
      enabledCount: enabled.length,
      dashcamEnabled: !!(configs.dashcam && configs.dashcam.enabled),
    };
  },
  /** 功能配置面板视图快照（浏览器端复用 core/ui 面板渲染用；字段 getter/已知回调在此求值） */
  async panelSnapshot() {
    await loadAllConfigs({ preLogin: false });
    const featureViews = [];
    for (const f of features()) {
      try {
        const cfg = configs[f.id] || {};
        featureViews.push({
          id: f.id,
          label: f.label || f.id,
          internal: !!f.internal,
          storageKey: f.storageKey || '',
          version: f.version || 0,
          defaults: jsonSafe(f.defaults || {}) || {},
          config: jsonSafe(cfg) || {},
          fields: (Array.isArray(f.fields) ? f.fields : []).map((fd) =>
            serializeFieldView(fd, cfg, f.id),
          ),
        });
      } catch (e) {
        featureViews.push({
          id: f.id,
          label: f.label || f.id,
          error: String((e && e.message) || e),
        });
      }
    }
    // 菜单组（playerBasics 等）配置也在 configs 里，但不在 features() 中；从菜单树收集
    const menu = jsonSafe(menuForHost(MENU, { dashcam: false })) || [];
    const groups = [];
    const walk = (nodes) => {
      for (const n of nodes || []) {
        if (n.kind === 'group') {
          groups.push({
            id: n.id,
            label: n.label || n.id,
            storageKey: n.storageKey || '',
            defaults: { enabled: !!n.defaultEnabled },
            config: jsonSafe(configs[n.id] || { enabled: !!n.defaultEnabled }) || {
              enabled: false,
            },
          });
        }
        if (n.children) walk(n.children);
      }
    };
    walk(menu);
    const gates = { cq26Open: false, kvkOpen: false };
    try {
      gates.cq26Open = !!gameData.cq26IsOpen();
    } catch (e) {}
    try {
      gates.kvkOpen = !!kvk.isKVK();
    } catch (e) {}
    let diamond = null;
    try {
      diamond = jsonSafe(gameData.diamondTotal());
    } catch (e) {}
    let scene = null;
    try {
      const sc = root.cc && root.cc.director && root.cc.director.getScene();
      scene = (sc && sc.name) || null;
    } catch (e) {}
    try {
      worldState.refresh();
    } catch (e) {}
    return {
      ok: true,
      version: typeof __PCC_VERSION__ !== 'undefined' ? __PCC_VERSION__ : '0.0.0',
      channel: typeof __PCC_CHANNEL__ !== 'undefined' ? __PCC_CHANNEL__ : 'dev',
      ns: getNamespace(),
      scene,
      worldState: (() => {
        try {
          return {
            kind: worldState.kind(),
            place: worldState.place(),
            mapKind: worldState.mapKind(),
            crossMap: worldState.crossMap(),
          };
        } catch (e) {
          return null;
        }
      })(),
      gates,
      diamond,
      menu,
      groups,
      features: featureViews,
      generatedAt: Date.now(),
    };
  },
};

root.__pccSandbox = { netApi, bus, EVT, reactor, eventApi, game, activityHub, worldState, lab };
// 复用扩展 player 侦测：给 net-collect/log-collect 等提供 UID 与存储命名空间（同 extension boot）
try {
  startPlayerWatch();
} catch (e) {
  log.warn('startPlayerWatch failed: %s', (e && e.message) || e);
}
log.info('pcc sandbox bundle loaded (net/bus/reactor/activityHub)');
