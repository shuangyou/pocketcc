// shell-lab 构建信息：记录 shell 产物对应的扩展源码摘要，用于检测「扩展已更新但 shell 产物未重建」
import { readFileSync, existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashDir } from '../../../scripts/lib/hash-dir.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const SHELL_ROOT = resolve(HERE, '..', '..');
export const REPO_ROOT = resolve(SHELL_ROOT, '..');
export const BUILD_INFO_PATH = resolve(SHELL_ROOT, 'build', 'build-info.json');

/** 当前 extension/src 内容摘要（与 shell 产物构建时记录的口径一致） */
export async function extensionSrcHash() {
  return hashDir(resolve(REPO_ROOT, 'extension', 'src'));
}

/** 读取 build/build-info.json（不存在返回 null） */
export function readBuildInfoSync() {
  try {
    if (!existsSync(BUILD_INFO_PATH)) return null;
    return JSON.parse(readFileSync(BUILD_INFO_PATH, 'utf8'));
  } catch (e) {
    return null;
  }
}

/** 写/合并 build-info（记录 version/channel/扩展源码摘要/产物标记） */
export async function writeBuildInfo({ version, channel, artifact }) {
  let prev = null;
  try {
    prev = JSON.parse(await readFile(BUILD_INFO_PATH, 'utf8'));
  } catch (e) {}
  const hash = await extensionSrcHash();
  const artifacts = new Set(Array.isArray(prev && prev.artifacts) ? prev.artifacts : []);
  if (artifact) artifacts.add(artifact);
  const info = {
    version,
    channel,
    extensionSrcHash: hash,
    artifacts: Array.from(artifacts),
    builtAt: Date.now(),
  };
  await mkdir(resolve(SHELL_ROOT, 'build'), { recursive: true });
  await writeFile(BUILD_INFO_PATH, JSON.stringify(info, null, 2) + '\n', 'utf8');
  return info;
}

/** 检测扩展源码是否在最近一次 shell 构建后发生变化（服务启动/健康检查用） */
export async function checkExtensionSync() {
  const info = readBuildInfoSync();
  const current = await extensionSrcHash();
  if (!info || !info.extensionSrcHash) {
    return { built: false, stale: true, currentHash: current, builtHash: null, info: null };
  }
  return {
    built: true,
    stale: info.extensionSrcHash !== current,
    currentHash: current,
    builtHash: info.extensionSrcHash,
    info,
  };
}
