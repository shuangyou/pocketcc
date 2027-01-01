// 浏览器端功能配置页入口：复用 extension/src/core/ui/* 原面板，数据/动作接 shell 实例控制 API
// 用法：/panel（经 cockpit 同源代理 /instance-api → 实例控制口；也可 ?api= 覆盖，实例需 --control-port + --account）
import { mountUI } from '../../../extension/src/core/ui/index.js';
import { loadAllConfigs } from '../../../extension/src/core/registry.js';
import { setNamespace } from '../../../extension/src/core/storage.js';
import { hydrateSnapshot } from './remote-reactor.js';
import { setPanelSnapshot } from './panel-game-api.js';

function showFatal(err) {
  const pre = document.createElement('pre');
  pre.id = 'pcc-panel-error';
  pre.style.cssText =
    'margin:24px;padding:14px;border:1px solid rgba(255,140,140,.6);border-radius:10px;' +
    'background:rgba(60,20,20,.55);color:#ffd6d6;font:12px/1.6 ui-monospace,Consolas,monospace;white-space:pre-wrap;';
  pre.textContent = '功能配置面板初始化失败：\n' + String((err && err.stack) || err);
  document.body.appendChild(pre);
}

async function main() {
  const qs = new URLSearchParams(location.search);
  const alias = qs.get('alias');
  const api = String(
    qs.get('api') ||
      (alias ? '/instance-api/' + encodeURIComponent(alias) : '') ||
      window.__PCC_INSTANCE_API__ ||
      '/instance-api',
  ).replace(/\/$/, '');
  window.__PCC_INSTANCE_API__ = api;
  const title = document.getElementById('instance-label');
  if (title) title.textContent = alias ? alias + ' · ' + api : api;

  const res = await fetch(api + '/api/panel/snapshot');
  if (!res.ok) throw new Error('GET /api/panel/snapshot HTTP ' + res.status);
  const snap = await res.json();
  if (!snap || !snap.ok) throw new Error('panel snapshot invalid');
  setPanelSnapshot(snap);
  hydrateSnapshot(snap);
  if (snap.ns) setNamespace(snap.ns);
  await loadAllConfigs({ preLogin: false });
  await mountUI();
  document.title = '功能配置 · pocketcc Shell';
  // 默认展开面板，省去用户先点浮动图标
  try {
    const host = document.getElementById('pocketcc-host');
    const icon = host && host.shadowRoot && host.shadowRoot.querySelector('.pc-icon');
    if (icon) icon.click();
  } catch (e) {}
}

main().catch((err) => {
  console.error('[panel] init failed:', err);
  showFatal(err);
});
