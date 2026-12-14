/* 浏览器版 window.native 兼容层
 *
 * 桌面版由 electron/preload.cjs 暴露 window.native，渲染层拿不到 Node、也不能任意联网：
 * 行情请求走主进程白名单代理，K 线缓存落主进程磁盘。
 * 这里用同源 HTTP 接口实现同一份 API，桌面版 src/ 源码一行都不用改。
 *
 */
(function () {
  'use strict';

  var api = async function (url, opts) {
    try {
      var r = await fetch(url, opts);
      if (!r.ok) return null;
      return await r.json();
    } catch (e) {
      return null;
    }
  };

  window.native = {
    platform: 'web',
    isDesktop: false,

    // 与 electron/main.cjs 的 net:get 同构：返回 { ok, status, body }
    // headers 只用于 Infoway 的 apiKey；放在自定义头里，不进 URL
    apiGet: async function (url, headers) {
      var h = {};
      if (headers && headers.apiKey) h['x-tl-apikey'] = String(headers.apiKey);
      var r = await api('/api/net?u=' + encodeURIComponent(url), { headers: h });
      return r || { ok: false, status: 0, body: 'proxy unavailable' };
    },

    // JSON POST（Infoway 的 K 线接口）
    apiPost: async function (url, body, headers) {
      var h = { 'Content-Type': 'application/json' };
      if (headers && headers.apiKey) h['x-tl-apikey'] = String(headers.apiKey);
      var r = await api('/api/net?u=' + encodeURIComponent(url), {
        method: 'POST',
        headers: h,
        body: String(body || '{}'),
      });
      return r || { ok: false, status: 0, body: 'proxy unavailable' };
    },


    // 本机大模型（magpie）：浏览器没有主进程，走同源 /api/llm 代理。
    // 返回契约与桌面版 IPC 一致：{ ok, status, body }
    llmChat: async function (payload) {
      try {
        var r = await fetch('/api/llm', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload || {}),
        });
        if (!r.ok) return { ok: false, status: r.status, body: 'HTTP ' + r.status };
        return await r.json();
      } catch (e) {
        return { ok: false, status: 0, body: String((e && e.message) || e) };
      }
    },

    // Pine 脚本：浏览器版没有主进程，同源 POST /api/pine（服务端跑同一个 worker）。
    // 返回契约与桌面 IPC 一致：{ ok, data } 或 { ok:false, error }
    pineRun: async function (payload) {
      try {
        var r = await fetch('/api/pine', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload || {}),
        });
        if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
        return await r.json();
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    },

    // 跨窗口共享状态：浏览器版由服务端 /api/state 持有同一份（复用 electron/sharedState.cjs）。
    // 没有推送通道，跨标签页用 BroadcastChannel + 低频轮询兜底。
    stateGet: async function () {
      try {
        var r = await fetch('/api/state');
        if (!r.ok) return null;
        return await r.json();
      } catch (e) { return null; }
    },
    statePatch: async function (payload) {
      try {
        var r = await fetch('/api/state', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload || {}),
        });
        if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
        return await r.json();
      } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
    },
    winInfo: async function () { return { id: 1, ownerId: 1, isOwner: true }; },
    onStateChanged: function (cb) {
      var lastRev = -1;
      var bc = null;
      var timer = setInterval(async function () {
        var snap = await window.native.stateGet();
        if (snap && Number.isFinite(snap.rev) && snap.rev !== lastRev) {
          lastRev = snap.rev;
          cb({ rev: snap.rev, snapshot: snap, changed: [] });
        }
      }, 3000);
      try {
        if (typeof BroadcastChannel === 'function') {
          bc = new BroadcastChannel('tl-shared');
          bc.onmessage = function () { /* 轮询会拿到，这里只用来提前唤醒 */ };
        }
      } catch (e) { bc = null; }
      return function () { clearInterval(timer); if (bc) { try { bc.close(); } catch (e) {} } };
    },
    onOwnerChanged: function () { return function () {}; },
    probeWindows: async function () { return { ok: false, error: 'web' }; },
    actWindows: async function () { return { ok: false, error: 'web' }; },

    openExternal: function (url) {
      try { window.open(url, '_blank', 'noopener,noreferrer'); } catch (e) { /* noop */ }
    },

    // 图表快照 → 剪贴板：浏览器没有主进程 clipboard，走 Async Clipboard API。
    // 契约与桌面版 IPC 一致：{ ok, width, height } / { ok:false, error }
    clipImage: async function (payload) {
      try {
        var dataUrl = String((payload && payload.dataUrl) || '');
        var comma = dataUrl.indexOf(',');
        if (comma < 0) return { ok: false, error: '截图数据格式不对' };
        var mime = (/^data:([^;]+)/.exec(dataUrl.slice(0, comma)) || [])[1] || 'image/png';
        var bin = atob(dataUrl.slice(comma + 1));
        var bytes = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
        if (!navigator.clipboard || !window.ClipboardItem) {
          return { ok: false, error: '当前浏览器不支持图片剪贴板' };
        }
        await navigator.clipboard.write([new ClipboardItem(
          (function () { var o = {}; o[mime] = new Blob([bytes], { type: mime }); return o; })(),
        )]);
        return { ok: true };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    },

    appInfo: async function () {
      return { version: '1.0.0', platform: 'web', desktop: false, web: true };
    },

    cacheRead: async function (key) {
      var r = await api('/api/cache?key=' + encodeURIComponent(key));
      // 与桌面 preload 的 cache:read 返回结构保持一致：klcache 需要 {ok, rows}。
      return r && Array.isArray(r.rows) ? { ok: true, rows: r.rows } : { ok: false };
    },
    cacheWrite: async function (key, rows) {
      var r = await api('/api/cache?key=' + encodeURIComponent(key), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(rows || []),
      });
      return !!(r && r.ok);
    },
    cacheStats: async function () {
      return (await api('/api/cache/stats')) || null;
    },
    cacheClear: async function () {
      await api('/api/cache', { method: 'DELETE' });
      return true;
    },

    setFullScreen: function (v) {
      try {
        if (v && document.documentElement.requestFullscreen) document.documentElement.requestFullscreen();
        else if (!v && document.exitFullscreen) document.exitFullscreen();
      } catch (e) { /* noop */ }
    },

    // 原生菜单在浏览器里不存在；返回空的取消订阅函数即可
    onMenu: function () { return function () {}; },
  };

  window.__TL_WEB__ = true;
})();
