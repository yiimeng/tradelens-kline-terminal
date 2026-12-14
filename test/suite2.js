/* 测试套件 2：边界条件、竞态、持久化往返、内存与 UI 流程 */
(async () => {
  const R = [];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (fn, ms = 20000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { if (fn()) return true; } catch { /* retry */ }
      await wait(150);
    }
    return false;
  };
  const test = async (name, fn) => {
    try {
      const r = await fn();
      R.push({ name, pass: r === undefined ? true : !!r.pass, info: r === undefined ? '' : (r.info || '') });
    } catch (e) {
      R.push({ name, pass: false, info: 'EXCEPTION: ' + e.message });
    }
  };

  try {
    const tl = window.tradelens;
    if (!tl) throw new Error('tradelens 未启动');
    let c = tl.charts[0].chart;
    if (!(await waitFor(() => c.bars.length > 200))) throw new Error('行情未就绪');

    /* ---------------------------------------------------------- 边界条件 */
    await test('边界/空数据不崩', () => {
      const backup = c.bars;
      c.setData([]);
      c.render();
      c.renderOverlay();
      c.setData(backup);
      return { pass: c.bars.length === backup.length };
    });
    await test('边界/单根K线不崩', () => {
      const backup = c.bars;
      c.setData([{ ...backup[0] }]);
      c.render();
      c.renderOverlay();
      const ok = c.panes[0].scale.max > c.panes[0].scale.min;
      c.setData(backup);
      return { pass: ok };
    });
    await test('边界/一字线（开高低收相同）', () => {
      const backup = c.bars;
      const flat = backup.slice(-60).map((b) => ({ ...b, o: 100, h: 100, l: 100, c: 100 }));
      c.setData(flat);
      c.render();
      const span = c.panes[0].scale.max - c.panes[0].scale.min;
      c.setData(backup);
      return { pass: span > 0 && Number.isFinite(span), info: `span=${span}` };
    });
    await test('边界/极小价格位数', () => {
      const backup = c.bars;
      c.setData(backup.slice(-60).map((b) => ({ ...b, o: 0.00000123, h: 0.0000013, l: 0.0000012, c: 0.00000125 })));
      c.render();
      const d = c.digits;
      c.setData(backup);
      return { pass: d >= 7, info: `digits=${d}` };
    });
    await test('边界/乱序实时K线被忽略', () => {
      const last = c.bars[c.bars.length - 1];
      const n0 = c.bars.length;
      c.updateBar({ ...last, t: last.t - 3600 * 5 });
      return { pass: c.bars.length === n0 };
    });
    await test('边界/同时间戳K线覆盖而非追加', () => {
      const last = c.bars[c.bars.length - 1];
      const n0 = c.bars.length;
      c.updateBar({ ...last, c: last.c + 1 });
      const okLen = c.bars.length === n0;
      const okVal = c.bars[c.bars.length - 1].c === last.c + 1;
      c.updateBar(last);
      return { pass: okLen && okVal };
    });

    /* ------------------------------------------------------------ 竞态 */
    await test('竞态/连续切换品种后不残留上一个标的的数据', async () => {
      // 先切到有数据的 ETH，记下它的价格签名
      tl.applySymbol('ETHUSDT');
      await waitFor(() => c.bars.length > 100, 15000);
      const sig = (bars) => bars.slice(0, 5).map((b) => b.c.toFixed(4)).join(',');
      const ethSig = sig(c.bars);

      // 连切两个标的：新标的拿不到数据时必须清空图，
      // 不能把 ETH 的 K 线留在图上配着 XRPUSDT 的名字（那是最坑的一种「没切换」）。
      // 注意别用 bars[0].t 判断残留：ETH 和 XRP 都是 1h×1000 根，
      // 首根时间戳完全一样，网络正常时两者都能拉到数据 → 会误判成残留。
      // 比价格内容才可靠（ETH 2000 多、XRP 1 块多，签名不可能撞）。
      tl.applySymbol('SOLUSDT');
      tl.applySymbol('XRPUSDT');
      await waitFor(() => c.symbol === 'XRPUSDT', 8000);
      await wait(1200);

      const stale = c.bars.length > 0 && ethSig && sig(c.bars) === ethSig;
      return {
        pass: c.symbol === 'XRPUSDT' && !stale,
        info: `${c.symbol} / ${c.bars.length} 根${stale ? '（残留了 ETH 的数据）' : ''}`,
      };
    });
    await test('竞态/切品种后画线按品种隔离', () => {
      const k1 = `tl.dw.${c.symbol}.${c.interval}`;
      const had = localStorage.getItem(k1);
      // 断网且该标的无缓存时图是空的，没有可落笔的 bar
      if (!c.bars.length) return { pass: true, info: '无 K 线（离线且无缓存），跳过' };
      c.drawings.add('hline', [{ t: c.bars[10].t, p: c.bars[10].c }], '#2962ff');
      c.emitChange();
      const now = localStorage.getItem(k1);
      c.drawings.clear();
      return { pass: now !== had, info: k1 };
    });
    await test('竞态/切周期后画线按周期隔离', async () => {
      tl.applyInterval('4h');
      // 这里验的是「周期切换后画线键跟着变」，不是「一定能拿到 4h 数据」
      // —— 断网时没缓存就是空的，所以只等 interval 生效
      const ok = await waitFor(() => c.interval === '4h', 15000);
      const key = `tl.dw.${c.symbol}.4h`;
      tl.applyInterval('1h');
      await waitFor(() => c.interval === '1h', 15000);
      return { pass: ok, info: key };
    });
    await test('竞态/切周期后指标仍在', async () => {
      const n = c.indicators.length;
      tl.applyInterval('1d');
      await waitFor(() => c.interval === '1d' && c.bars.length > 50, 15000);
      const n2 = c.indicators.length;
      tl.applyInterval('1h');
      await waitFor(() => c.interval === '1h' && c.bars.length > 50, 15000);
      return { pass: n2 === n, info: `${n} → ${n2}` };
    });

    /* ------------------------------------------------------ 序列化往返 */
    await test('持久化/画线序列化往返一致', () => {
      c.drawings.clear();
      if (c.bars.length < 10) return { pass: true, info: '无 K 线（离线且无缓存），跳过' };
      c.drawings.add('trend', [{ t: c.bars[5].t, p: 100.5 }, { t: c.bars[9].t, p: 101.25 }], '#ab47bc');
      const snap = JSON.parse(JSON.stringify(c.drawings.serialize()));
      c.drawings.load(snap);
      const back = c.drawings.items[0];
      const ok = back.type === 'trend' && back.pts[0].p === 100.5 && back.pts[1].t === c.bars[9].t;
      c.drawings.clear();
      return { pass: ok, info: JSON.stringify(snap[0].pts) };
    });
    await test('持久化/状态键已写入', () => ({ pass: localStorage.getItem('tl.state.v4') !== null }));

    /* ------------------------------------------------------------ UI 流程 */
    await test('UI/搜索弹层可打开并返回结果', async () => {
      document.querySelector('#symTrigger').click();
      const got = await waitFor(() => document.querySelectorAll('#searchList .mrow').length > 0, 12000);
      const shown = document.querySelector('#searchModal').classList.contains('show');
      const rows = document.querySelectorAll('#searchList .mrow').length;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await wait(300);
      const blurred = document.activeElement.tagName !== 'INPUT';
      return { pass: shown && got && blurred, info: `rows=${rows}, blur=${blurred}` };
    });
    await test('UI/指标弹层列出全部指标', async () => {
      document.querySelector('#btnIndicators').click();
      await wait(300);
      const items = document.querySelectorAll('#indicatorPopover .pop-item').length;
      document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      await wait(100);
      return { pass: items >= 9, info: `${items} 项` };
    });
    await test('UI/自选增删', async () => {
      const n0 = tl.state.watchlist.length;
      tl.state.watchlist.push('OPUSDT');
      document.querySelector('#btnAddSym').click();
      await wait(300);
      const n1 = document.querySelectorAll('#watchlist .wl-row').length;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      tl.state.watchlist = tl.state.watchlist.filter((s) => s !== 'OPUSDT');
      return { pass: n1 >= n0, info: `${n0} → ${n1}` };
    });
    await test('UI/键盘方向键平移', () => {
      const r0 = c.timeScale.rightOffset;
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
      const r1 = c.timeScale.rightOffset;
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      return { pass: r1 !== r0, info: `${r0.toFixed(1)} → ${r1.toFixed(1)}` };
    });
    await test('UI/截图导出为 PNG dataURL', () => {
      const url = c.screenshot();
      return { pass: typeof url === 'string' && url.startsWith('data:image/png;base64,') && url.length > 5000, info: `${Math.round(url.length / 1024)} KB` };
    });
    await test('UI/分屏按钮在视图切换左侧且能开第二个窗口', async () => {
      const btn = document.querySelector('#btnSplit');
      const seg = document.querySelector('#layoutSeg');
      if (!btn || !seg) return { pass: false, info: '分屏按钮或视图切换不存在' };
      if (btn.nextElementSibling !== seg) return { pass: false, info: '分屏按钮不在视图切换左侧' };
      // 契约检查：主进程必须回 { ok:true, id }，且重复调用复用同一个窗口
      const a = await window.native.splitWindow();
      const b = await window.native.splitWindow();
      // 视图状态仍各窗口一份（tl.state.v4.w2 存标的/周期/布局），但**自选不再是副本**：
      // 自选的唯一权威在主进程共享库，副窗口的存档里不应再出现 watch 字段。
      const ownKey = await waitFor(() => !!localStorage.getItem('tl.state.v4.w2'), 10000);
      await wait(400);
      const sharedSnap = window.native && window.native.stateGet
        ? await window.native.stateGet() : null;
      let subSlot = {};
      try { subSlot = JSON.parse(localStorage.getItem('tl.state.v4.w2') || '{}') || {}; } catch { subSlot = {}; }
      const sharedOk = !!(sharedSnap && sharedSnap.watch && Array.isArray(sharedSnap.watch.crypto)
        && sharedSnap.watch.crypto.length);
      const noSubCopy = subSlot.watch === undefined && subSlot.metalWatch === undefined;
      return {
        pass: !!(a && a.ok && typeof a.id === 'number' && b && b.ok && a.id === b.id
          && ownKey && sharedOk && noSubCopy),
        info: `id ${a && a.id} · 复用 ${a && b && a.id === b.id} · 共享 watch ${sharedSnap && sharedSnap.watch
          ? sharedSnap.watch.crypto.length : '-'} 项 · 副窗口无自选副本 ${noSubCopy}`,
      };
    });
    await test('UI/战场入口在收藏夹菜单第一项', async () => {
      // 顶栏不再有战场按钮，入口是收藏夹菜单的第一项；点开后再点收起
      const menu = document.querySelector('#favMenu');
      const first = menu && menu.querySelector('.fav-item[data-ext]');
      const panel = document.getElementById('warPanel');
      if (!first || first.dataset.ext !== 'war') return { pass: false, info: '收藏夹第一项不是战场' };
      if (document.getElementById('btnWar')) return { pass: false, info: '顶栏还留着战场按钮' };
      first.click();
      await wait(500);
      const opened = panel.classList.contains('show') && first.classList.contains('on');
      first.click();
      await wait(500);
      const closed = !panel.classList.contains('show') && !first.classList.contains('on');
      // 关掉后右侧槽位要还给自选
      const sideBack = document.getElementById('sidebar').offsetWidth > 100;
      return { pass: opened && closed && sideBack, info: `开 ${opened} / 收 ${closed} / 自选归位 ${sideBack}` };
    });
    await test('UI/快照按钮复制到剪贴板', async () => {
      const btn = document.querySelector('#btnShot');
      if (!btn) return { pass: false, info: '快照按钮不存在' };
      if (!btn.previousElementSibling || btn.previousElementSibling.id !== 'layoutSeg') {
        return { pass: false, info: '按钮不在视图切换右侧' };
      }
      btn.click();
      await wait(600);
      const text = document.querySelector('#toast').textContent;
      return { pass: /已复制到剪贴板/.test(text), info: text };
    });

    /* ------------------------------------------------------------ 内存 */
    await test('内存/500 次实时更新后堆增长可控', async () => {
      const before = performance.memory ? performance.memory.usedJSHeapSize : 0;
      const last = c.bars[c.bars.length - 1];
      // 断网且该标的没有本地缓存时首屏是空的，这时没有「最后一根」可更新
      if (!last) return { pass: true, info: '无 K 线（离线且无缓存），跳过' };
      for (let i = 0; i < 500; i += 1) {
        c.updateBar({ ...last, c: last.c + (i % 5) });
        if (i % 100 === 0) await wait(0);
      }
      c.updateBar(last);
      if (!performance.memory) return { pass: true, info: 'performance.memory 不可用' };
      const after = performance.memory.usedJSHeapSize;
      const mb = (after - before) / 1048576;
      return { pass: mb < 60, info: `Δ ${mb.toFixed(1)} MB` };
    });
    await test('内存/重复切换布局不累积图表实例', async () => {
      for (let i = 0; i < 3; i += 1) {
        tl.setLayout(4);
        await wait(250);
        tl.setLayout(1);
        await wait(250);
      }
      const cells = document.querySelectorAll('#grid .cell').length;
      return { pass: cells === 1 && tl.charts.length === 1, info: `cells=${cells}, charts=${tl.charts.length}` };
    });

    /* -------------------------------------------------------- 视觉回归 */
    await test('渲染/深色四图无异常', async () => {
      c = tl.charts[0].chart;
      c.setTheme('dark');
      const t0 = Date.now();
      tl.setLayout(4);
      // 4 张图并发冷启动取数，本机偶发 15~20s；超时给到 30s，别把网速当成功能回归。
      const ok = await waitFor(() => tl.charts.length === 4 && tl.charts.every((e) => e.chart.bars.length > 0), 30000);
      const ms = Date.now() - t0;
      // 时间只写进 info 供观察，**不作为通过条件**：以前用 ms < 15000 当门槛，
      // 一次 15029ms（其中一张图还差几根没到）就被误判失败，实际重试即通过。
      // waitFor 的 30s 超时已经是「真卡死」的兜底。
      return { pass: ok, info: `${ms} ms · ` + tl.charts.map((e) => `${e.chart.symbol}:${e.chart.bars.length}`).join(', ') };
    });
    await test('渲染/快照拼合当前布局的全部图表', async () => {
      // 上一条刚切到 4 图；快照必须铺满整个 #grid，而不是只截当前激活的那张
      const gridEl = document.getElementById('grid');
      const dpr = window.devicePixelRatio || 1;
      const url = tl.captureCharts();
      const img = document.createElement('img');
      const loaded = await new Promise((res) => {
        img.onload = () => res(true);
        img.onerror = () => res(false);
        img.src = url;
      });
      const gr = gridEl.getBoundingClientRect();
      const n = tl.charts.length;
      const single = tl.charts[0] ? Math.round(tl.charts[0].chart.w * dpr) : 0;
      const pass = loaded
        && Math.abs(img.width - Math.round(gr.width * dpr)) <= 2
        && Math.abs(img.height - Math.round(gr.height * dpr)) <= 2
        && (n === 1 || img.width > single + 10);
      return { pass, info: `${n} 图 · 合成 ${img.width}×${img.height} · 画布 ${Math.round(gr.width * dpr)}×${Math.round(gr.height * dpr)} · 单图宽 ${single}` };
    });

    const pass = R.filter((x) => x.pass).length;
    return { total: R.length, pass, fail: R.length - pass, failed: R.filter((x) => !x.pass) };
  } catch (e) {
    return { fatal: e.message, stack: String(e.stack || '').split('\n').slice(0, 5), partial: R };
  }
})();
