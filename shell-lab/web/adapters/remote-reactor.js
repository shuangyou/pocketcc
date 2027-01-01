// 浏览器端 remote reactor 适配器（esbuild alias 替换 extension/src/core/reactor.js）
// 面板 bundle 不加载 features.entry/游戏运行时：spec 由实例 /api/panel/snapshot 提供（字段视图已求值）；
// setConfig → POST 实例 /api/feat/panel-config（用实例真实 spec.toModuleCfg 归一 + applyFeature）。
const specs = new Map();
const running = new Map();

function apiBase() {
  return String(window.__PCC_INSTANCE_API__ || '/instance-api').replace(/\/$/, '');
}

/** 把快照里展开后的字段描述符还原成面板字段组件可消费的形态（函数回调用 __computed 包装） */
function hydrateField(fd) {
  const out = Object.assign({}, fd || {});
  const fns = Array.isArray(fd && fd.__fns) ? fd.__fns : [];
  const comp = (fd && fd.__computed) || {};
  delete out.__fns;
  delete out.__computed;
  if (fns.includes('showIf')) out.showIf = () => !!comp.showIf;
  if (fns.includes('secCollapsible')) out.secCollapsible = () => !!comp.secCollapsible;
  if (fns.includes('secCollapsed')) out.secCollapsed = () => !!comp.secCollapsed;
  if (fns.includes('secSummary')) out.secSummary = () => String(comp.secSummary || '');
  if (fns.includes('options')) {
    if (comp.options !== undefined) out.options = comp.options;
  }
  if (fns.includes('levelOptions')) {
    if (comp.levelOptions !== undefined) out.levelOptions = comp.levelOptions;
  }
  if (fns.includes('maxStar')) {
    if (comp.maxStar !== undefined) out.maxStar = comp.maxStar;
  }
  if (fns.includes('all')) {
    if (comp.all !== undefined) out.all = comp.all;
  }
  if (fns.includes('get')) {
    const v = comp.get;
    out.get = () => (v == null ? '' : v);
  }
  if (fns.includes('todayText')) {
    const map = comp.todayText || {};
    out.todayText = (key) => map[key] || '';
  }
  if (fns.includes('levelBounds')) {
    const map = comp.levelBounds || {};
    out.levelBounds = (mo) => (mo && map[mo.key]) || null;
  }
  return out;
}

/** 用实例快照填充浏览器端 spec 列表（internal 三个由 registry INTERNAL_FEATURES 自带，跳过避免重复） */
export function hydrateSnapshot(snap) {
  specs.clear();
  running.clear();
  for (const f of (snap && snap.features) || []) {
    if (!f || !f.id || f.internal) continue;
    if (f.error) continue;
    specs.set(f.id, {
      id: f.id,
      label: f.label || f.id,
      storageKey: f.storageKey || '',
      version: f.version || 0,
      defaults: f.defaults || {},
      fields: (Array.isArray(f.fields) ? f.fields : []).map(hydrateField),
      // registry.applyFeature 需要该钩子；面板原始 cfg 直接传给实例侧真实 toModuleCfg 归一
      toModuleCfg: (c) => Object.assign({}, c || {}),
    });
  }
}

/** 用实例状态初始化 running 标记（可选） */
export function seedRunning(status) {
  const feats = status && status.runtime && status.runtime.features;
  if (!feats) return;
  for (const [id, info] of Object.entries(feats)) running.set(id, !!(info && info.running));
}

export const reactor = {
  register(spec) {
    if (!spec || typeof spec.id !== 'string') return;
    if (specs.has(spec.id)) return;
    specs.set(spec.id, spec);
  },
  list() {
    return Array.from(specs.values());
  },
  registerGate() {},
  isRunning(id) {
    return !!running.get(id);
  },
  isEnabled(id) {
    return !!running.get(id);
  },
  setConfig(id, cfg) {
    fetch(apiBase() + '/api/feat/panel-config', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, cfg }),
    })
      .then((r) => r.json())
      .then((j) => {
        if (j && j.ok) running.set(id, !!j.running);
        else if (j && j.error) console.warn('[panel] remote config rejected:', id, j.error);
      })
      .catch((e) => console.warn('[panel] remote setConfig failed:', id, e));
  },
};
