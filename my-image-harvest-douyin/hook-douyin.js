/**
 * hook-douyin.js —— 抖音页面主世界嗅探
 *
 * 为什么要主世界：内容脚本运行在隔离世界（isolated world），它包装的
 * window.fetch / XMLHttpRequest 只是隔离世界里的副本，页面脚本发出的请求
 * 不经过它，包装完全无效（上一版就在这里卡了很久）。
 *
 * 行为边界：
 *  - 只读：clone 响应副本，不改请求、不改响应、不阻断播放、不主动发请求；
 *  - 只处理抖音作品/详情/流相关接口，静态资源直接跳过；
 *  - 单响应 2MB 上限，超出不解析（避免内存压力）；
 *  - 结果经 window.postMessage 回传隔离世界，消息带 __dyHook 标记。
 */
(function () {
  if (window.__dyHookInstalled) return;
  window.__dyHookInstalled = true;

  var API_RE = /aweme|\/feed|\/recommend|\/post|\/detail|\/video\/|item_list|\/note\/|\/module\//i;
  var STATIC_RE = /\.(png|jpe?g|gif|webp|svg|ico|woff2?|css|mp3|json)(\?|$)/i;
  var MAX_BODY = 2 * 1024 * 1024;

  function post(payload) {
    try {
      payload.__dyHook = true;
      window.postMessage(payload, '*');
    } catch (e) { /* 序列化失败不影响页面 */ }
  }

  function sendBody(url, body) {
    if (!body || body.length > MAX_BODY) return;
    post({ type: 'dy-api', url: String(url || ''), body: String(body) });
  }

  // ---------- 读取页面内嵌数据（主世界才看得到 window 变量） ----------
  function readSsr() {
    var out = [];
    try {
      if (window._ROUTER_DATA) out.push(JSON.stringify(window._ROUTER_DATA));
    } catch (e) { /* ignore */ }
    try {
      if (window.__INITIAL_STATE__) out.push(JSON.stringify(window.__INITIAL_STATE__));
    } catch (e) { /* ignore */ }
    try {
      if (window.RENDER_DATA) out.push(JSON.stringify(window.RENDER_DATA));
    } catch (e) { /* ignore */ }
    for (var i = 0; i < out.length; i++) {
      post({ type: 'dy-ssr', source: 'window', body: out[i] });
    }
    return out.length;
  }

  // 隔离世界请求一次页面内嵌数据（脚本注入早于数据就绪时用）
  window.addEventListener('message', function (ev) {
    if (ev.source !== window) return;
    var d = ev.data;
    if (d && d.__dyReq === 'ssr') readSsr();
  });

  // ---------- 包装 fetch ----------
  var origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function () {
      var p = origFetch.apply(this, arguments);
      try {
        var reqUrl = '';
        var a0 = arguments[0];
        if (typeof a0 === 'string') reqUrl = a0;
        else if (a0 && a0.url) reqUrl = a0.url;
        if (reqUrl && !STATIC_RE.test(reqUrl) && API_RE.test(reqUrl)) {
          p.then(function (resp) {
            try {
              var clone = resp.clone();
              clone.text().then(function (text) { sendBody(reqUrl, text); }).catch(function () {});
            } catch (e) { /* ignore */ }
          }).catch(function () {});
        }
      } catch (e) { /* ignore */ }
      return p;
    };
  }

  // ---------- 包装 XMLHttpRequest ----------
  var origOpen = XMLHttpRequest.prototype.open;
  var origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url) {
    try { this.__dyUrl = url; } catch (e) { /* ignore */ }
    return origOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function () {
    var xhr = this;
    try {
      xhr.addEventListener('load', function () {
        try {
          var u = xhr.__dyUrl || '';
          if (u && !STATIC_RE.test(u) && API_RE.test(u)) sendBody(u, xhr.responseText);
        } catch (e) { /* ignore */ }
      });
    } catch (e) { /* ignore */ }
    return origSend.apply(this, arguments);
  };

  // ---------- 记录 WebSocket 连接（只记地址，不解析帧） ----------
  var OrigWs = window.WebSocket;
  if (typeof OrigWs === 'function') {
    var WrappedWs = function (url, protocols) {
      try { post({ type: 'dy-ws', url: String(url || '') }); } catch (e) { /* ignore */ }
      return protocols === undefined ? new OrigWs(url) : new OrigWs(url, protocols);
    };
    WrappedWs.prototype = OrigWs.prototype;
    WrappedWs.CONNECTING = OrigWs.CONNECTING;
    WrappedWs.OPEN = OrigWs.OPEN;
    WrappedWs.CLOSING = OrigWs.CLOSING;
    WrappedWs.CLOSED = OrigWs.CLOSED;
    window.WebSocket = WrappedWs;
  }

  // ---------- 代页面取视频字节（关键：Referer 只有页面自己发得出来） ----------
  // 后台 fetch 无法设置 Referer（浏览器禁止脚本设置该头，referrer 选项在
  // chrome-extension:// 发起方下也会被剥离），douyinvod 无 Referer 一律 403。
  // 实测：同一条链接裸请求 403，加 Referer: https://www.douyin.com/ 即 200。
  // 所以把取值动作放回页面主世界：请求天然带页面 Referer。
  //
  // 两个坑（都实测确认过）：
  //  1) CDN 返回 Access-Control-Allow-Origin: *，此时带 credentials:'include'
  //     会被浏览器直接拒（Failed to fetch），必须用 'omit'。
  //  2) 大文件（实测有 159MB 的）无法经消息通道搬运，改为页面内直接下载落盘。
  window.addEventListener('message', function (ev) {
    if (ev.source !== window) return;
    var d = ev.data;
    if (!d || d.__dyFetch !== 'req' || !d.id) return;
    var id = d.id;
    var url = String(d.url || '');
    var maxInline = Number(d.max) > 0 ? Number(d.max) : 48 * 1024 * 1024;
    var filename = String(d.filename || '');
    var finish = function (payload) {
      payload.__dyFetch = 'res';
      payload.id = id;
      try { window.postMessage(payload, '*'); } catch (e) { /* ignore */ }
    };
    if (!/^https:\/\//i.test(url)) { finish({ ok: false, error: '非法地址' }); return; }
    var f = (typeof origFetch === 'function') ? origFetch : window.fetch;

    var doDirect = function (resp) {
      return resp.blob().then(function (blob) {
        var name = filename || ('douyin_' + Date.now() + '.mp4');
        var href = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = href;
        a.download = name;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        setTimeout(function () {
          try { URL.revokeObjectURL(href); a.remove(); } catch (e) { /* ignore */ }
        }, 60000);
        finish({ ok: true, direct: true, size: blob.size, filename: name });
      });
    };

    f.call(window, url, { credentials: 'omit' }).then(function (resp) {
      if (!resp.ok) { finish({ ok: false, status: resp.status }); return; }
      var cl = parseInt(resp.headers.get('content-length') || '0', 10);
      if (cl > maxInline && filename) { return doDirect(resp); }
      return resp.arrayBuffer().then(function (buf) {
        // 没拿到 content-length 但实际超大：也转直下，避免撑爆消息通道
        if (buf.byteLength > maxInline && filename) {
          var blob = new Blob([buf], { type: 'video/mp4' });
          var href = URL.createObjectURL(blob);
          var a = document.createElement('a');
          a.href = href;
          a.download = filename;
          a.style.display = 'none';
          document.body.appendChild(a);
          a.click();
          setTimeout(function () { try { URL.revokeObjectURL(href); a.remove(); } catch (e) {} }, 60000);
          finish({ ok: true, direct: true, size: blob.size, filename: filename });
          return;
        }
        finish({ ok: true, status: resp.status, buffer: buf, size: buf.byteLength });
      });
    }).catch(function (e) {
      // omit 被拒时再试一次带凭证（少数 CDN 反射 Origin 才允许带 Cookie）
      f.call(window, url, { credentials: 'include' }).then(function (resp) {
        if (!resp.ok) { finish({ ok: false, status: resp.status }); return; }
        var cl = parseInt(resp.headers.get('content-length') || '0', 10);
        if (cl > maxInline && filename) { return doDirect(resp); }
        return resp.arrayBuffer().then(function (buf) {
          finish({ ok: true, status: resp.status, buffer: buf, size: buf.byteLength });
        });
      }).catch(function (e2) {
        // 两种凭证模式都失败：用 no-cors 探一下网络是否可达，
        // 好把"CORS/CSP 拦截"和"网络不通"区分开，下次报错才有信息量
        var msg = String((e2 && e2.message) || e2);
        f.call(window, url, { mode: 'no-cors', credentials: 'omit' }).then(function () {
          finish({ ok: false, error: msg + '（网络可达，判定为 CORS 或页面 CSP 拦截）' });
        }).catch(function () {
          finish({ ok: false, error: msg + '（网络不可达）' });
        });
      });
    });
  });

  // 注入即尝试读一次
  try { readSsr(); } catch (e) { /* ignore */ }
})();