// 浏览器端 main->bridge 宿主：把扩展 storage.js 的 postMessage 协议转发到实例控制 API /api/bridge
// 与扩展壳 bridge.js 同协议（main->bridge / bridge->main，同 id），只是后端换成 shell 实例。
(function () {
  var qs = new URLSearchParams(location.search);
  var alias = qs.get('alias');
  var api = String(
    qs.get('api') ||
      (alias ? '/instance-api/' + encodeURIComponent(alias) : '') ||
      window.__PCC_INSTANCE_API__ ||
      '/instance-api',
  ).replace(/\/$/, '');
  window.__PCC_INSTANCE_API__ = api;

  window.addEventListener('message', async function (event) {
    if (event.source !== window) return;
    var msg = event.data;
    if (!msg || typeof msg !== 'object' || msg.dir !== 'main->bridge') return;
    var reply = { __ns: msg.__ns, dir: 'bridge->main', id: msg.id };
    try {
      if (msg.op === 'get' || msg.op === 'set' || msg.op === 'remove') {
        var res = await fetch(api + '/api/bridge', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ op: msg.op, key: msg.key, value: msg.value }),
        });
        var j = await res.json();
        if (!res.ok || !j || !j.ok) throw new Error((j && j.error) || 'bridge HTTP ' + res.status);
        if (msg.op === 'get') {
          if (j.found) reply.result = j.value;
        } else {
          reply.result = true;
        }
      } else if (msg.op === 'cred-refresh') {
        reply.result = undefined;
      } else {
        // 升级通道等其他 op：shell 面板不提供对应宿主能力，按空结果回执避免调用方挂起
        reply.result = undefined;
      }
    } catch (e) {
      reply.error = String((e && e.message) || e);
    }
    window.postMessage(reply, '*');
  });
})();
