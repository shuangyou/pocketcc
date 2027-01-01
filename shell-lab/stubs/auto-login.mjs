// 壳内免扫码登录：等价于 extension/src/core/auto-login.js 的最小实现（无 chrome.*，只在沙箱内 hook）
// 做三件事：
//   1) 预置 token（localStorage topwar_app_serverToken + platformCore.saveServerToken 预热 U）
//   2) 包 PlatformCore.setServerListParam：无新鲜 code 时回放 token/platform（QQ 另补 webgameqqCode）
//   3) 包 PlatformCore.setLoginParam：从 serverInfoToken 解出 platform 覆写
// token 解析复用 extension/src/core/accounts-io.js 的 parseToken（单一来源；壳只保留游戏 hook 胶水）。
import { parseToken } from '../../extension/src/core/accounts-io.js';

/** token 自描述字段（兼容旧调用口；真实解析在 accounts-io.parseToken） */
export function tokenFields(token) {
  const p = parseToken(token);
  return { serverId: p.serverId, platform: p.platform, uid: p.uid };
}

/**
 * 在 Script bundle 加载完成后调用（PlatformCore 模块此时可 require）。
 * @param {object} sandbox vm 沙箱全局对象（含 __require）
 * @param {{token?: string, qqCode?: string}} cred 凭证
 * @param {(msg: string, ...args: any[])=>void} log 日志
 * @returns {{installed: boolean, reason?: string, token?: string, fields?: object}}
 */
export function installAutoLogin(sandbox, cred, log = console.log) {
  const req = sandbox.__require;
  if (typeof req !== 'function') return { installed: false, reason: 'window.__require 未就位' };
  let PlatformCore;
  let LocalStorageUtils;
  try {
    PlatformCore = req('PlatformCore');
    LocalStorageUtils = req('LocalStorageUtils');
  } catch (e) {
    return { installed: false, reason: 'require 失败: ' + (e && e.message) };
  }
  const pc = PlatformCore && PlatformCore.instance;
  if (!pc || typeof pc.setServerListParam !== 'function') {
    return { installed: false, reason: 'PlatformCore.instance.setServerListParam 缺失' };
  }

  let token = cred.token || '';
  let qqCode = cred.qqCode || '';

  const origSave = pc.saveServerToken;
  pc.saveServerToken = function (t) {
    origSave.call(this, t);
    if (t) {
      token = t;
      LocalStorageUtils.set('app_serverToken', t);
      log('auto-login: saveServerToken mirrored (len=%d)', t.length);
    }
  };

  const origSetServerList = pc.setServerListParam;
  pc.setServerListParam = function (param) {
    origSetServerList.call(this, param);
    if (param.code) {
      // 新鲜凭证优先于缓存回放（与扩展逻辑一致）
      if (param.platform === 'webgameqq') {
        LocalStorageUtils.set('app_webgameqqCode', param.code);
        qqCode = param.code;
      } else {
        qqCode = '';
      }
      return;
    }
    const tok = LocalStorageUtils.get('app_serverToken') || token;
    if (!tok) return;
    const fields = tokenFields(tok);
    if (!fields.platform) return;
    param.token = tok;
    param.platform = fields.platform;
    if (fields.platform === 'webgameqq') {
      const code = LocalStorageUtils.get('app_webgameqqCode') || qqCode;
      param.code = code;
      qqCode = code || '';
    }
    log(
      'auto-login: replay token into serverList params (platform=%s serverId=%s)',
      fields.platform,
      fields.serverId,
    );
  };

  const origSetLogin = pc.setLoginParam;
  pc.setLoginParam = function (param) {
    origSetLogin.call(this, param);
    if (!param.serverInfoToken) return;
    try {
      const f = tokenFields(param.serverInfoToken);
      if (f.platform) param.platform = f.platform;
    } catch (e) {
      log('auto-login: decode serverInfoToken failed:', e && e.message);
    }
  };

  if (!qqCode) {
    try {
      qqCode = LocalStorageUtils.get('app_webgameqqCode') || '';
    } catch (e) {}
  }
  if (qqCode) LocalStorageUtils.set('app_webgameqqCode', qqCode);

  let fields = null;
  if (token) {
    fields = tokenFields(token);
    LocalStorageUtils.set('app_serverToken', token);
    // 预热 U（setLoginParam 的 serverInfoToken 来源）并清掉会干扰选服的历史键（与扩展一致）
    pc.saveServerToken(token);
    LocalStorageUtils.del('app_gameServer');
    LocalStorageUtils.del('app_loginFlowArgs');
    log(
      'auto-login: preheated token platform=%s serverId=%s uid=%s',
      fields.platform,
      fields.serverId,
      fields.uid,
    );
  } else {
    log('auto-login: no token supplied, leave game login flow untouched');
  }

  return { installed: true, token, fields: fields || undefined };
}
