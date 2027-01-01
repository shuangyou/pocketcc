// cockpit 总览页（新页面，独立于扩展 popup/panel）：读取账号目录摘要并展示
(function () {
  var grid = document.getElementById('grid');
  var summary = document.getElementById('summary');
  var refreshBtn = document.getElementById('refresh');

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtTime(ms) {
    if (!ms) return '—';
    try {
      return new Date(ms).toLocaleString();
    } catch (e) {
      return String(ms);
    }
  }

  function card(a, inst) {
    var status = inst
      ? inst.online
        ? '运行中 · ' + esc(inst.scene || '—') + (inst.pccInstalled ? ' · 已接入协议' : ' · 登录中')
        : '<span class="err">离线 / 未启动</span>'
      : '未接入';
    var lifecycle = '';
    if (inst && inst.online && inst.managed) {
      lifecycle =
        ' <button class="btn small" data-act="stop" data-alias="' +
        esc(a.alias) +
        '">停止</button>';
    } else if (!inst || !inst.online) {
      lifecycle =
        ' <button class="btn primary small" data-act="start" data-alias="' +
        esc(a.alias) +
        '">启动</button>';
    }
    return (
      '<div class="card">' +
      '<div class="card-head"><span class="name">' +
      esc(a.name || a.alias) +
      '</span>' +
      '<a class="alias" href="/accounts">' +
      esc(a.alias) +
      '</a>' +
      lifecycle +
      '</div>' +
      '<div class="kv">' +
      '<span class="k">UID</span><span class="v">' +
      esc(a.uid || '—') +
      '</span>' +
      '<span class="k">区服</span><span class="v">' +
      (a.serverId ? 's' + esc(a.serverId) : '—') +
      '</span>' +
      '<span class="k">平台</span><span class="v">' +
      esc(a.platform || '—') +
      '</span>' +
      '<span class="k">本地存储</span><span class="v">' +
      esc(a.localStorageKeys) +
      ' 键</span>' +
      '<span class="k">配置/数据</span><span class="v">' +
      esc(a.bridgeKeys) +
      ' 键</span>' +
      '<span class="k">更新时间</span><span class="v">' +
      esc(fmtTime(a.updatedAt)) +
      '</span>' +
      '<span class="k">实例状态</span><span class="v">' +
      status +
      '</span>' +
      '<span class="k">功能配置</span><span class="v"><a href="/panel?alias=' +
      encodeURIComponent(a.alias) +
      '">打开功能配置页</a></span>' +
      '</div></div>'
    );
  }

  async function fetchInstances() {
    try {
      var r = await fetch('/api/instances');
      if (!r.ok) return { aliases: [], running: {} };
      var j = await r.json();
      return { aliases: (j && j.aliases) || [], running: (j && j.running) || {} };
    } catch (e) {
      return { aliases: [], running: {} };
    }
  }

  async function fetchStatus(alias) {
    try {
      var r = await fetch('/instance-api/' + encodeURIComponent(alias) + '/api/status');
      if (!r.ok) return { online: false };
      var s = await r.json();
      return {
        online: !!(s && s.ok),
        scene: s && s.runtime && s.runtime.scene,
        pccInstalled: !!(s && s.pccInstalled),
      };
    } catch (e) {
      return { online: false };
    }
  }

  async function refresh() {
    summary.textContent = '正在读取账号目录…';
    summary.className = 'sub';
    try {
      var results = await Promise.all([fetch('/api/accounts'), fetchInstances()]);
      var r = results[0];
      var aliases = results[1].aliases;
      var running = results[1].running;
      if (!r.ok) throw new Error('HTTP ' + r.status);
      var data = await r.json();
      var accounts = data.accounts || [];
      var statusMap = {};
      await Promise.all(
        accounts
          .filter(function (a) {
            return aliases.indexOf(a.alias) >= 0;
          })
          .map(async function (a) {
            var st = await fetchStatus(a.alias);
            st.managed = !!running[a.alias];
            statusMap[a.alias] = st;
          }),
      );
      summary.textContent = '共 ' + accounts.length + ' 个账号 · 目录 ' + (data.accountsDir || '');
      if (!accounts.length) {
        grid.innerHTML =
          '<div class="empty">还没有账号。点右上角进入「账号管理（扩展原页面）」导入，' +
          '或用 <code>node scripts/account.mjs add &lt;别名&gt; --cred &lt;file&gt;</code> 添加。</div>';
        return;
      }
      grid.innerHTML = accounts
        .map(function (a) {
          return card(
            a,
            aliases.indexOf(a.alias) >= 0 ? statusMap[a.alias] || { online: false } : null,
          );
        })
        .join('');
    } catch (e) {
      summary.textContent = '读取失败：' + String((e && e.message) || e);
      summary.className = 'sub err';
    }
  }

  grid.addEventListener('click', async function (ev) {
    var t = ev.target;
    if (!t || t.tagName !== 'BUTTON' || !t.getAttribute) return;
    var act = t.getAttribute('data-act');
    var alias = t.getAttribute('data-alias');
    if (!act || !alias) return;
    t.disabled = true;
    try {
      var resp = await fetch('/api/instances/' + act, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ alias: alias }),
      });
      var j = await resp.json();
      if (!resp.ok || !j || !j.ok) throw new Error((j && j.error) || 'HTTP ' + resp.status);
      summary.textContent = (act === 'start' ? '已启动 ' : '已停止 ') + alias;
      setTimeout(refresh, 1500);
    } catch (e) {
      summary.textContent =
        (act === 'start' ? '启动失败：' : '停止失败：') + String((e && e.message) || e);
      summary.className = 'sub err';
      t.disabled = false;
    }
  });

  refreshBtn.addEventListener('click', function () {
    refresh();
  });
  refresh();
  setInterval(refresh, 10000);
})();
