// 浏览器端 scene-watcher 适配（esbuild alias 替换 extension/src/core/scene-watcher.js）
// 面板只读 worldAllows / getCurrentScene；这里按实例场景快照放行（真实场景门控由实例 reactor 负责）。
export function worldAllows() {
  return true;
}

export function getCurrentScene() {
  const s = window.__PCC_PANEL_SNAPSHOT__;
  return (s && s.scene) || null;
}

export function startSceneWatcher() {}
