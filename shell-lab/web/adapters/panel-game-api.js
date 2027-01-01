// 浏览器端 game-api 适配（esbuild alias 替换 extension/src/core/game-api.js）
// 面板 UI 只读少量游戏态（活动闸门 / KVK / 钻石）；实例通过 /api/panel/snapshot 推送只读快照，
// 不在浏览器端加载游戏运行时，也不复制扩展业务逻辑。
function snap() {
  return window.__PCC_PANEL_SNAPSHOT__ || {};
}

export function setPanelSnapshot(s) {
  window.__PCC_PANEL_SNAPSHOT__ = s || {};
}

export const gameData = {
  cq26IsOpen() {
    return !!(snap().gates && snap().gates.cq26Open);
  },
  isKVK() {
    return !!(snap().gates && snap().gates.kvkOpen);
  },
  diamondTotal() {
    return snap().diamond || { base: null, bag: 0, total: null };
  },
  myUidStr() {
    const m = /u(\d+)\.$/.exec(snap().ns || '');
    return m ? m[1] : '';
  },
  level() {
    return 0;
  },
  energy() {
    return null;
  },
};

export const kvk = {
  isKVK() {
    return !!(snap().gates && snap().gates.kvkOpen);
  },
};

export const l10n = {
  tableRow() {
    return null;
  },
  tableRows() {
    return [];
  },
};

export const worldSignals = {
  mapTypeName() {
    return (snap().worldState && snap().worldState.mapKind) || 'kvk';
  },
};
