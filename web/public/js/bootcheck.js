/* 启动兜底检测：若 ES Module 因 file:// 协议被拦截，给出可操作提示，避免白屏。
 *
 * 另一个职责是「运行期报错面板」：未捕获异常 / Promise 拒绝都弹一条。
 * 面板必须是**可直接复制**的纯文本（含标题、堆栈、位置、时间），
 * 这样排查时把文字贴出来就行，不用截图（省事也省 token）。
 */
(function () {
  var MAX_BANNERS = 3;

  /** 复制到剪贴板：先试 clipboard API，不行退 execCommand（打包后的 app:// 两种都要覆盖） */
  function legacyCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('style', 'position:fixed;left:-9999px;top:0;opacity:0');
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
    document.body.removeChild(ta);
    return ok;
  }

  function copyText(text) {
    var p;
    try {
      p = (navigator.clipboard && navigator.clipboard.writeText)
        ? navigator.clipboard.writeText(text).then(function () { return true; }, function () { return legacyCopy(text); })
        : Promise.resolve(legacyCopy(text));
    } catch (err) {
      p = Promise.resolve(legacyCopy(text));
    }
    return p;
  }

  function mkBtn(text, style) {
    var b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    b.setAttribute('style', [
      'flex:0 0 auto', 'font:11px/1 ui-monospace,Menlo,monospace', 'padding:4px 8px',
      'border-radius:5px', 'cursor:pointer', 'background:transparent',
      'border:1px solid rgba(255,180,180,.45)', 'color:#ffc9c9',
    ].join(';') + (style ? ';' + style : ''));
    return b;
  }

  /** 复制用的完整文本：报错类型 + 堆栈 + 位置 + 时间 + 版本，粘到对话里就能定位 */
  function fullText(title, detail, meta) {
    var lines = ['[TradeLens 报错] ' + title];
    if (meta) lines.push(meta);
    if (detail) lines.push('', detail);
    return lines.join('\n');
  }

  function banner(title, detail, meta) {
    var text = fullText(title, detail, meta);

    // 同一条报错反复触发（例如每帧都抛）时只累加次数，不刷屏
    var key = title + '\u0000' + String(detail || '').slice(0, 200);
    var exist = document.querySelector('[data-tl-err="' + encodeURIComponent(key) + '"]');
    if (exist) {
      var c = (Number(exist.dataset.tlN) || 1) + 1;
      exist.dataset.tlN = String(c);
      var cnt = exist.querySelector('[data-tl-count]');
      if (cnt) { cnt.textContent = '×' + c; cnt.style.display = 'inline'; }
      return;
    }

    var box = document.createElement('div');
    box.dataset.tlErr = encodeURIComponent(key);
    box.dataset.tlN = '1';
    box.setAttribute('style', [
      'position:fixed', 'left:0', 'right:0', 'bottom:0', 'z-index:99999',
      'background:#2b1113', 'color:#ffb4b4', 'border-top:1px solid #5a2226',
      'font:11.5px/1.6 ui-monospace,Menlo,monospace', 'padding:8px 12px 10px',
      'max-height:42vh', 'overflow:auto', 'white-space:pre-wrap',
      'user-select:text', '-webkit-user-select:text', 'cursor:text',
    ].join(';'));

    var head = document.createElement('div');
    head.setAttribute('style', 'display:flex;align-items:center;gap:8px;position:sticky;top:0;background:#2b1113;padding-bottom:4px');

    var titleEl = document.createElement('span');
    titleEl.setAttribute('style', 'flex:1 1 auto;min-width:0;font-weight:700;color:#ffd0d0;user-select:text');
    titleEl.textContent = title;
    head.appendChild(titleEl);

    var countEl = document.createElement('span');
    countEl.dataset.tlCount = '1';
    countEl.setAttribute('style', 'flex:0 0 auto;color:#ff9a9a;display:none');
    head.appendChild(countEl);

    var btnCopy = mkBtn('复制报错');
    btnCopy.addEventListener('click', function () {
      copyText(text).then(function (ok) {
        btnCopy.textContent = ok ? '已复制 ✓' : '选中手动复制';
        setTimeout(function () { btnCopy.textContent = '复制报错'; }, 1400);
      });
    });
    head.appendChild(btnCopy);

    var btnClose = mkBtn('关闭');
    btnClose.addEventListener('click', function () { box.remove(); });
    head.appendChild(btnClose);

    box.appendChild(head);

    var pre = document.createElement('pre');
    pre.setAttribute('style', 'margin:0;white-space:pre-wrap;word-break:break-word;font:inherit;color:#ffb4b4;user-select:text');
    pre.textContent = detail || '';
    box.appendChild(pre);

    box.addEventListener('keydown', function (e) { if (e.key === 'Escape') box.remove(); });

    document.body.appendChild(box);
    // 只留最近几条，老报错自动清掉，别把画面糊住
    var all = document.querySelectorAll('[data-tl-err]');
    for (var i = 0; i < all.length - MAX_BANNERS; i += 1) all[i].remove();
  }

  /** 给报错面板附一行环境信息：定位「哪个版本、哪个协议、什么窗口尺寸」都用得上 */
  function metaLine() {
    var nav = navigator.userAgent || '';
    return 'at ' + new Date().toLocaleString('zh-CN', { hour12: false })
      + ' · ' + location.protocol + '//' + (location.host || location.pathname)
      + ' · ' + (window.innerWidth || 0) + 'x' + (window.innerHeight || 0)
      + ' · ' + nav.replace(/^Mozilla\/5\.0\s*/, '').slice(0, 90);
  }

  window.addEventListener('error', function (e) {
    var where = (e.filename ? e.filename.split('/').slice(-2).join('/') : '') + ':' + (e.lineno || '');
    banner('运行错误：' + (e.message || '未知错误'),
      where + (e.error && e.error.stack ? '\n' + e.error.stack : ''), metaLine());
  });
  window.addEventListener('unhandledrejection', function (e) {
    var r = e.reason;
    banner('未捕获的 Promise 异常', (r && (r.stack || r.message)) || String(r), metaLine());
  });

  function showHint() {
    if (window.__TL_BOOTED) return;
    var box = document.createElement('div');
    box.setAttribute('style', [
      'position:fixed', 'inset:0', 'z-index:9999', 'display:flex',
      'align-items:center', 'justify-content:center',
      'background:#0f1420', 'color:#d6dae4', 'font:13px/1.9 -apple-system,"PingFang SC",sans-serif',
      'padding:40px', 'text-align:left',
    ].join(';'));
    box.innerHTML = ''
      + '<div style="max-width:620px">'
      + '<div style="font-size:16px;font-weight:600;margin-bottom:12px">TradeLens 需要以本地服务方式打开</div>'
      + '<div style="color:#9aa0ad">直接双击 HTML 时，浏览器会因 CORS 策略拦截 ES Module 脚本，页面无法启动。<br>'
      + '在项目根目录执行下面任意一条命令，然后访问提示的地址即可：</div>'
      + '<pre style="background:#171b26;border:1px solid #2a2e39;border-radius:8px;padding:12px 14px;margin:14px 0;color:#7ee787;overflow:auto">'
      + 'python3 -m http.server 8080 --directory src\n'
      + '# 然后浏览器打开 http://localhost:8080'
      + '</pre>'
      + '<div style="color:#6b7280;font-size:11.5px">打包成 .app 后由 Electron 通过 app:// 协议加载，不存在此限制。</div>'
      + '</div>';
    document.body.appendChild(box);
  }

  if (document.readyState === 'complete') setTimeout(showHint, 1800);
  else window.addEventListener('load', function () { setTimeout(showHint, 1800); });
})();
