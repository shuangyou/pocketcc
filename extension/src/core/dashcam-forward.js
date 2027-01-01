// dashcam 上送请求构造（单一真相源）：background service worker 与 shell-lab 宿主共用。
// 只认 loopback 端口（主机/路径写死 127.0.0.1），落盘前统一脱敏；浏览器扩展与 Node 宿主均可调用。
import { normalizePort } from './dashcam-endpoint.js';
import { redactJsonText } from './redact.js';

/** @type {number} 单批上送体上限（正常批次 256KB/128KB，超限说明调用方异常） */
export const DASHCAM_MAX_BYTES = 16 * 1024 * 1024;
/** @type {number} dashcam POST 超时；本地接收器无响应时不能把调用方拖死 */
export const DASHCAM_TIMEOUT_MS = 10000;

/**
 * 从消息里取 dashcam 端口：优先 port；老版本正文只带 url 时，只接受 loopback 主机并取其端口。
 * 非 loopback / 非法 URL 一律回落默认端口——绝不把消息里的主机名当请求目标。
 * @param {{port?:*, url?:*}} msg 上送消息
 * @returns {number}
 */
export function dashcamPortOf(msg) {
  if (msg.port !== undefined && msg.port !== null && msg.port !== '') {
    return normalizePort(msg.port);
  }
  if (typeof msg.url === 'string') {
    try {
      const u = new URL(msg.url);
      if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) {
        return normalizePort(u.port || 7391);
      }
    } catch (e) {
      // 非法 URL 回落默认端口
    }
  }
  return 7391;
}

/**
 * 构造发往 dashcam 的 POST（url/headers/body）；path 由消息类型决定，绝不接受消息自带主机。
 * @param {{type?:string, op?:string, port?:*, url?:*, session?:string, ndjson?:string, uid?:string, startTs?:number, note?:string, done?:boolean, run?:string}} msg
 * @returns {{url:string, headers:Object<string,string>, body:string}}
 */
export function buildDashcamPost(msg) {
  const isLog = msg.type === 'dashcam-log-flush' || msg.op === 'dashcam-log-flush';
  const path = isLog ? 'log' : 'ingest';
  const url = `http://127.0.0.1:${dashcamPortOf(msg)}/${path}`;
  // 最后一道脱敏：即使跑的是旧远程体（自身不含脱敏），落盘前也把 token 字段换成 ***。
  const body = redactJsonText(String(msg.ndjson || ''));
  if (body.length > DASHCAM_MAX_BYTES) throw new Error('dashcam payload too large');
  const uid = /^[A-Za-z0-9_-]{1,32}$/.test(String(msg.uid || '')) ? String(msg.uid) : 'anon';
  const session = /^[A-Za-z0-9._-]{1,120}$/.test(String(msg.session || ''))
    ? String(msg.session)
    : '';
  const run = /^[A-Za-z0-9._-]{1,120}$/.test(String(msg.run || '')) ? String(msg.run) : '';
  const start = Number.isFinite(Number(msg.startTs)) ? String(Math.trunc(Number(msg.startTs))) : '';
  return {
    url,
    headers: {
      'content-type': 'application/x-ndjson',
      'x-session': session,
      'x-run': run,
      'x-uid': uid,
      'x-start': start,
      // HTTP 头只能携 Latin-1；note 可能含中文，必须 percent 编码，dashcam 侧 decodeURIComponent。
      'x-note': encodeURIComponent(String(msg.note || '').slice(0, 200)),
      'x-done': msg.done ? '1' : '',
    },
    body,
  };
}

/**
 * POST 一批上送到本机 dashcam（127.0.0.1:<port>/ingest|log），返回 HTTP 状态码。
 * @param {object} msg 上送消息（同 buildDashcamPost）
 * @returns {Promise<number>} HTTP 状态码
 */
export async function sendDashcam(msg) {
  const req = buildDashcamPost(msg);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), DASHCAM_TIMEOUT_MS);
  try {
    const res = await fetch(req.url, {
      method: 'POST',
      headers: req.headers,
      body: req.body,
      signal: ctl.signal,
    });
    return res.status;
  } finally {
    clearTimeout(timer);
  }
}
