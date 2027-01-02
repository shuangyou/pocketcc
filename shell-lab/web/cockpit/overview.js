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

  var cacheStatusEl = document.getElementById('cache-status');
  var cacheRefreshBtn = document.getElementById('cache-refresh');
  var cachePollTimer = 0;
  function renderCacheStatus(j) {
    if (!cacheStatusEl) return;
    if (!j || !j.ok) {
      cacheStatusEl.textContent = '游戏缓存：状态不可用';
      cacheStatusEl.className = 'sub';
      return;
    }
    var state = j.state || 'idle';
    if (state === 'running') {
      cacheStatusEl.textContent =
        '游戏缓存：拉取中 · ' +
        (j.current || 'index.html') +
        '（已完成 ' +
        (j.fetched || 0) +
        ' 个文件）';
      cacheStatusEl.className = 'sub';
    } else if (state === 'done') {
      cacheStatusEl.textContent = j.message || '游戏缓存：已就绪';
      cacheStatusEl.className = 'sub ok';
    } else if (state === 'error') {
      cacheStatusEl.textContent = j.message || '游戏缓存：拉取失败';
      cacheStatusEl.className = 'sub err';
    } else {
      cacheStatusEl.textContent = j.hasCache
        ? '游戏缓存：已就绪'
        : '游戏缓存：尚未拉取（缺失 cache/index.html）';
      cacheStatusEl.className = j.hasCache ? 'sub ok' : 'sub err';
    }
  }
  function loadCacheStatus() {
    fetch('/api/cache/status')
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (j) {
        renderCacheStatus(j);
        clearTimeout(cachePollTimer);
        if (j && j.state === 'running') {
          cachePollTimer = setTimeout(loadCacheStatus, 1000);
        }
      })
      .catch(function () {
        renderCacheStatus(null);
      });
  }
  if (cacheRefreshBtn) {
    cacheRefreshBtn.addEventListener('click', function () {
      cacheRefreshBtn.disabled = true;
      fetch('/api/cache/fetch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ force: true }),
      })
        .then(function (r) {
          return r.ok ? r.json() : null;
        })
        .then(function (j) {
          renderCacheStatus(j);
          clearTimeout(cachePollTimer);
          cachePollTimer = setTimeout(loadCacheStatus, 800);
        })
        .catch(function () {
          renderCacheStatus(null);
        })
        .finally(function () {
          cacheRefreshBtn.disabled = false;
        });
    });
  }
  loadCacheStatus();

  var importBtn = document.getElementById('import-plugin');
  var importBox = document.getElementById('import-box');
  var importFolder = document.getElementById('import-folder');
  var importSubmit = document.getElementById('import-submit');
  var importCancel = document.getElementById('import-cancel');
  var importStatus = document.getElementById('import-status');
  if (importBtn && importBox) {
    importBtn.addEventListener('click', function () {
      importBox.hidden = !importBox.hidden;
      if (importStatus) {
        importStatus.textContent = '';
        importStatus.className = 'sub';
      }
    });
    if (importFolder) {
      importFolder.addEventListener('change', function () {
        var files = Array.from(importFolder.files || []);
        if (!files.length) return;
        importStatus.textContent = '已选择文件夹内 ' + files.length + ' 个文件';
        importStatus.className = 'sub';
      });
    }
    if (importCancel) {
      importCancel.addEventListener('click', function () {
        importBox.hidden = true;
      });
    }
    if (importSubmit) {
      importSubmit.addEventListener('click', async function () {
        var files = Array.from((importFolder && importFolder.files) || []);
        var mf = files.find(function (f) {
          return f.name.toLowerCase() === 'headless.json';
        });
        if (!mf) {
          importStatus.textContent = '所选文件夹缺少 headless.json，请选择插件包所在文件夹';
          importStatus.className = 'sub err';
          return;
        }
        importSubmit.disabled = true;
        importStatus.textContent = '正在校验并导入…';
        importStatus.className = 'sub';
        try {
          var manifestText = await mf.text();
          var manifest;
          try {
            manifest = JSON.parse(manifestText);
          } catch (e) {
            throw new Error('headless.json 不是合法 JSON', { cause: e });
          }
          var targetName = String((manifest && manifest.file) || '').trim();
          var bf = null;
          if (targetName) {
            bf = files.find(function (f) {
              var rel = String(f.webkitRelativePath || f.name);
              return (
                f.name === targetName ||
                f.name.toLowerCase() === targetName.toLowerCase() ||
                rel.toLowerCase().endsWith('/' + targetName.toLowerCase())
              );
            });
          }
          if (!bf) {
            var jsCandidates = files.filter(function (f) {
              return /^pocketcc-headless-.*\.js$/i.test(f.name);
            });
            if (jsCandidates.length === 1) bf = jsCandidates[0];
          }
          if (!bf) {
            throw new Error(
              '文件夹中缺少清单指定的插件文件：' +
                (targetName || 'pocketcc-headless-*.js') +
                '（请选择包含 headless.json 与对应 .js 的文件夹）',
            );
          }
          var bundleText = await bf.text();
          var resp = await fetch('/api/update/import', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ manifest: manifest, bundle: bundleText }),
          });
          var j = await resp.json();
          if (!resp.ok || !j || !j.ok) throw new Error((j && j.error) || 'HTTP ' + resp.status);
          importStatus.textContent =
            '已从文件夹导入 v' +
            j.ver +
            '（' +
            bf.name +
            '），重启对应账号实例后生效（当前运行中的实例仍用旧包）';
          importStatus.className = 'sub ok';
        } catch (e) {
          importStatus.textContent = '导入失败：' + String((e && e.message) || e);
          importStatus.className = 'sub err';
        } finally {
          importSubmit.disabled = false;
        }
      });
    }
  }

  var frameLogin = document.getElementById('frame-login');
  var frameRun = document.getElementById('frame-run');
  var frameIdle = document.getElementById('frame-idle');
  var frameSave = document.getElementById('frame-save');
  var frameStatus = document.getElementById('frame-status');
  function fillFrameInputs(cfg) {
    if (!cfg) return;
    if (frameLogin && document.activeElement !== frameLogin) frameLogin.value = cfg.loginHz;
    if (frameRun && document.activeElement !== frameRun) frameRun.value = cfg.runHz;
    if (frameIdle && document.activeElement !== frameIdle) frameIdle.value = cfg.idleHz;
  }
  function loadFrameConfig() {
    if (!frameSave) return;
    fetch('/api/frame-config')
      .then(function (r) {
        return r.json();
      })
      .then(function (j) {
        if (j && j.ok) fillFrameInputs(j.config);
      })
      .catch(function () {});
  }
  if (frameSave) {
    frameSave.addEventListener('click', async function () {
      frameSave.disabled = true;
      if (frameStatus) {
        frameStatus.textContent = '正在保存并推送…';
        frameStatus.className = 'sub';
      }
      try {
        var resp = await fetch('/api/frame-config', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            loginHz: Number(frameLogin.value),
            runHz: Number(frameRun.value),
            idleHz: Number(frameIdle.value),
          }),
        });
        var j = await resp.json();
        if (!resp.ok || !j || !j.ok) throw new Error((j && j.error) || 'HTTP ' + resp.status);
        fillFrameInputs(j.config);
        var applied = Array.isArray(j.applied) ? j.applied : [];
        var okCount = applied.filter(function (x) {
          return x.ok;
        }).length;
        var failCount = applied.length - okCount;
        if (frameStatus) {
          frameStatus.textContent =
            '已保存：登录 ' +
            j.config.loginHz +
            ' / 运行 ' +
            j.config.runHz +
            ' / 空闲 ' +
            j.config.idleHz +
            ' Hz' +
            (applied.length
              ? '，已推送 ' +
                okCount +
                ' 个运行实例' +
                (failCount ? '（' + failCount + ' 个失败）' : '')
              : '（当前无运行实例，下次启动生效）');
          frameStatus.className = 'sub ok';
        }
      } catch (e) {
        if (frameStatus) {
          frameStatus.textContent = '保存失败：' + String((e && e.message) || e);
          frameStatus.className = 'sub err';
        }
      } finally {
        frameSave.disabled = false;
      }
    });
  }
  loadFrameConfig();
  refresh();
  setInterval(refresh, 10000);
})();
