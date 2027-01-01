// shell-lab web 适配层：给浏览器里的扩展原文件（popup.html / popup.js）提供 chrome.* 兼容 shim
// 原则：不改动 extension 源码；popup 的新功能只要继续走这些 chrome API 就自动继承。
(function () {
  var NOTIFY_ID = '__pcc_shell_toast__';

  /** 轻提示（Shell 模式下不存在的浏览器能力 / 暂未接入的实例操作） */
  function notify(msg) {
    if (typeof document === 'undefined' || !document.body) return;
    var el = document.getElementById(NOTIFY_ID);
    if (!el) {
      el = document.createElement('div');
      el.id = NOTIFY_ID;
      el.style.cssText =
        'position:fixed;left:50%;bottom:14px;transform:translateX(-50%);max-width:330px;' +
        'padding:8px 12px;border-radius:8px;background:rgba(16,22,32,.94);color:#cfe8ff;' +
        'font:12px/1.5 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;' +
        'border:1px solid rgba(255,255,255,.18);z-index:99999;box-shadow:0 6px 20px rgba(0,0,0,.35);';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.style.display = 'block';
    clearTimeout(el.__t);
    el.__t = setTimeout(function () {
      el.style.display = 'none';
    }, 4200);
  }

  function jsonHeaders() {
    return { 'content-type': 'application/json' };
  }

  function storageGet(keys) {
    var list = [];
    if (keys == null)
      return fetch('/api/storage').then(function (r) {
        return r.json();
      });
    if (typeof keys === 'string') list = [keys];
    else if (Array.isArray(keys)) list = keys;
    else if (typeof keys === 'object') list = Object.keys(keys);
    var qs = new URLSearchParams();
    for (var i = 0; i < list.length; i++) qs.append('key', list[i]);
    return fetch('/api/storage?' + qs.toString()).then(function (r) {
      if (!r.ok) throw new Error('storage get ' + r.status);
      return r.json();
    });
  }

  function storageSet(obj) {
    var entries = Object.keys(obj || {}).map(function (k) {
      return fetch('/api/storage', {
        method: 'POST',
        headers: jsonHeaders(),
        body: JSON.stringify({ key: k, value: obj[k] }),
      }).then(function (r) {
        if (!r.ok) throw new Error('storage set ' + r.status);
        return r.json();
      });
    });
    return Promise.all(entries).then(function () {});
  }

  function storageRemove(keys) {
    var list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : [];
    return Promise.all(
      list.map(function (k) {
        return fetch('/api/storage', {
          method: 'POST',
          headers: jsonHeaders(),
          body: JSON.stringify({ key: k, remove: true }),
        }).then(function (r) {
          return r.json();
        });
      }),
    ).then(function () {});
  }

  /** Shell 模式下没有游戏标签页：不伪造 tab，打开类操作只给提示（实例启停后续由独立 cockpit 页面接入） */
  function notifyForUrl(url) {
    var u = String(url || '');
    if (/pcc_login=1/.test(u)) {
      notify(
        'Shell 模式：登录由自动登录链路完成，无需打开游戏页；请用「导入账号…」或 scripts/account.mjs 添加账号。',
      );
      return;
    }
    var m = /[?&]uid=(\d+)/.exec(u);
    notify(
      m
        ? 'Shell 模式：已选择账号 ' + m[1] + '（实例启停管理将在后续 cockpit 页面接入）'
        : 'Shell 模式：游戏页操作不适用',
    );
  }

  window.chrome = {
    storage: {
      local: {
        get: storageGet,
        set: storageSet,
        remove: storageRemove,
        clear: function () {
          return fetch('/api/storage/clear', { method: 'POST' }).then(function () {});
        },
      },
    },
    tabs: {
      query: function () {
        return Promise.resolve([]);
      },
      create: function (props) {
        notifyForUrl(props && props.url);
        try {
          window.close();
        } catch (e) {}
        return Promise.resolve({ id: 0, url: (props && props.url) || '' });
      },
      update: function (tabId, props) {
        return Promise.resolve(Object.assign({ id: tabId }, props || {}));
      },
      reload: function () {
        return Promise.resolve();
      },
    },
    windows: {
      update: function () {
        return Promise.resolve({});
      },
    },
    scripting: {
      executeScript: function () {
        return Promise.resolve([]);
      },
    },
    runtime: {
      getManifest: function () {
        return { version: typeof __PCC_VERSION__ !== 'undefined' ? __PCC_VERSION__ : '0.0.0' };
      },
    },
  };

  // 浏览器普通标签页里 window.close() 无法关闭（非脚本打开），改成无害 no-op，避免控制台警告
  try {
    window.close = function () {};
  } catch (e) {}

  // popup 启动后会把状态行写成「当前页不是游戏页」；Shell 模式下换成准确文案（只改展示，不改 popup 业务）
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('load', function () {
      setTimeout(function () {
        var el = document.getElementById('status');
        if (el && /当前页不是游戏页/.test(el.textContent || '')) {
          el.textContent = 'Shell 模式 · 账号库已连接（打开游戏页/扫码登录不适用）';
          el.className = 'status';
        }
      }, 300);
    });
  }
})();
