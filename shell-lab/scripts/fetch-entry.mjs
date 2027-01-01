// 拉取游戏入口与 bundle 清单（只下载落盘，不执行；缓存放 cache/，路径按 base URL 相对路径）
// 用法：node scripts/fetch-entry.mjs [baseUrl] [cacheDir]
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_BASE = 'https://warh5.rivergame.net/webgame/';
const DEFAULT_CACHE = resolve(HERE, '..', 'cache');

const base = (process.argv[2] || DEFAULT_BASE).replace(/\/?$/, '/');
const cacheDir = resolve(process.argv[3] || DEFAULT_CACHE);

async function fetchText(rel, { fresh = false } = {}) {
  const url = new URL(rel, base).href;
  const out = join(cacheDir, rel);
  // 内容寻址文件（带哈希）已落盘就不再重下；index.html 每次刷新
  if (!fresh && existsSync(out)) {
    return {
      rel,
      ok: true,
      status: 200,
      bytes: 0,
      text: await readFile(out, 'utf8'),
      cached: true,
    };
  }
  const res = await fetch(url);
  if (!res.ok) return { rel, ok: false, status: res.status, text: '' };
  const text = await res.text();
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, text, 'utf8');
  return { rel, ok: true, status: res.status, bytes: Buffer.byteLength(text), text };
}

// 把 window._CCSettings={...} 这类对象字面量转成 JSON（只补键名引号，不用 eval）
function literalToJson(s) {
  const body = s.replace(/^\s*window\._CCSettings\s*=\s*/, '').replace(/;\s*$/, '');
  return body.replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":');
}

const log = (...a) => console.log(...a);

const index = await fetchText('index.html', { fresh: true });
if (!index.ok) {
  console.error('index.html 拉取失败:', index.status);
  process.exit(1);
}
log(`index.html ${index.bytes} bytes`);

const refs = [...index.text.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]);
// index.html 内联脚本用 loadScript 动态拉引擎（debug 分支两个名字都收）
const engineRefs = [
  ...new Set([...index.text.matchAll(/cocos2d-js[\w.-]*\.js/g)].map((m) => m[0])),
];
log('scripts:', refs, 'engine:', engineRefs);

const files = {};
for (const rel of [...refs, ...engineRefs]) {
  if (/^https?:/.test(rel)) continue; // 第三方脚本不入 cache
  const r = await fetchText(rel);
  files[rel] = r;
  log(`  ${rel} -> ${r.ok ? r.bytes + ' bytes' : 'HTTP ' + r.status}`);
}

// settings 解析出 bundleVers / jsList / launchScene
const settingsRel = refs.find((r) => /settings\.[0-9a-f]+\.js$/.test(r));
if (settingsRel && files[settingsRel].ok) {
  const json = literalToJson(files[settingsRel].text);
  let settings;
  try {
    settings = JSON.parse(json);
  } catch (e) {
    console.error('settings 解析失败:', e.message);
    process.exit(2);
  }
  log('platform:', settings.platform, 'launchScene:', settings.launchScene);
  log('jsList:', settings.jsList);
  log('bundleVers:', settings.bundleVers);

  for (const e of settings.jsList || []) {
    const rel = `src/${e}`;
    const r = await fetchText(rel);
    log(`  ${rel} -> ${r.ok ? (r.cached ? 'cached' : r.bytes + ' bytes') : 'HTTP ' + r.status}`);
  }

  for (const [name, ver] of Object.entries(settings.bundleVers || {})) {
    for (const file of [`config.${ver}.json`, `index.${ver}.js`]) {
      const rel = `assets/${name}/${file}`;
      const r = await fetchText(rel);
      log(`  ${rel} -> ${r.ok ? r.bytes + ' bytes' : 'HTTP ' + r.status}`);
    }
  }
}

// 已落盘文件总览
const summary = [];
for (const [rel, r] of Object.entries(files)) if (r.ok) summary.push(`${rel}: ${r.bytes}`);
log('done. cache =', cacheDir);
log(summary.join('\n'));
