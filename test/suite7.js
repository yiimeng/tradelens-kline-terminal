/* 测试套件 7：长时运行、WebSocket 断线重连、反复切布局的资源回收、尺寸抖动 */
(async () => {
  const R = [];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (fn, ms = 25000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { if (fn()) return true; } catch { /* retry */ }
      await wait(120);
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

    /* ------------------------------------------- 长跑：超过 6000 根后裁剪 */
    await test('长跑/裁剪后时间尺根数与实际一致', () => {
      const a = tl.charts[0].chart;
      a.stopReplay();
      const r0 = a.render;
      const o0 = a.renderOverlay;
      a.render = () => {};
      a.renderOverlay = () => {};
      const n = a.bars.length;
      const last = a.bars[n - 1];
      const step = n > 1 ? last.t - a.bars[n - 2].t : 3600;
      let t = last.t;
      let pushed = 0;
      let sawSlice = false;
      let prev = a.bars.length;
      // 灌到内部触发裁剪（根数回落）为止，确保断言落在裁剪发生的那一刻
      while (pushed < 9000) {
        t += step;
        pushed += 1;
        a.updateBar({ t, o: last.c, h: last.c * 1.001, l: last.c * 0.999, c: last.c, v: 1 });
        if (a.bars.length < prev) { sawSlice = true; break; }
        prev = a.bars.length;
      }
      const lenAfter = a.bars.length;
      const count = a.timeScale.count;
      a.render = r0;
      a.renderOverlay = o0;
      a.render();
      return { pass: sawSlice && count === lenAfter,
        info: `推进 ${pushed} 根触发裁剪=${sawSlice}，裁剪后 ${lenAfter} 根，timeScale.count=${count}` };
    });
    await test('长跑/裁剪后末根仍在画布内', () => {
      const a = tl.charts[0].chart;
      a.timeScale.scrollToRealtime();
      a.render();
      const x = a.timeScale.x(a.bars.length - 1);
      const ok = x > 0 && x <= a.plotW + 1;
      return { pass: ok, info: `x(末根)=${x.toFixed(1)} plotW=${a.plotW}` };
    });

    /* ------------------------------------------- WebSocket 断线重连 */
    await test('链路/断线后自动重连', async () => {
      const feed = tl.charts[0].feed;
      if (!feed || !feed.ws) return { pass: false, info: '无活动连接' };
      const oldWs = feed.ws;
      oldWs.close();                          // 模拟网络掉线
      const scheduled = await waitFor(() => feed.retry > 0, 5000);
      const back = await waitFor(() => feed.ws && feed.ws !== oldWs && feed.ws.readyState === 1, 12000);
      return { pass: scheduled && back, info: `重试计数=${feed.retry} readyState=${feed.ws ? feed.ws.readyState : 'null'}` };
    });
    await test('链路/主动关闭后不再重连', async () => {
      const feed = tl.charts[0].feed;
      feed.close();
      const r0 = feed.retry;
      await wait(3200);
      const ok = feed.closed === true && feed.ws === null && feed.retry === r0;
      // 恢复连接，避免影响后续测试
      feed.connect();
      await waitFor(() => feed.ws && feed.ws.readyState === 1, 12000);
      return { pass: ok, info: `closed=${feed.closed} ws=${feed.ws ? 'alive' : 'null'} retry=${feed.retry}` };
    });

    /* ------------------------------------------- 反复切布局的资源回收 */
    await test('布局/反复切换不残留节点', async () => {
      const oldFeeds = [];
      for (let k = 0; k < 4; k += 1) {
        for (const e of tl.charts) oldFeeds.push(e.feed);
        tl.setLayout(k % 2 === 0 ? 4 : 1);
        await waitFor(() => tl.charts.length === (k % 2 === 0 ? 4 : 1)
          && tl.charts.every((e) => e.chart.bars.length > 0), 30000);
      }
      tl.setLayout(4);
      await waitFor(() => tl.charts.length === 4 && tl.charts.every((e) => e.chart.bars.length > 0), 30000);
      const cells = document.querySelectorAll('#grid .cell').length;
      const timers = tl.charts.filter((e) => e.chart.replay.timer).length;
      const closed = oldFeeds.filter((f) => f && f.closed === true).length;
      const ok = cells === 4 && tl.charts.length === 4 && timers === 0 && closed === oldFeeds.length;
      return { pass: ok, info: `DOM ${cells} 个 / 实例 ${tl.charts.length} / 残留定时器 ${timers} / 旧连接已关 ${closed}/${oldFeeds.length}` };
    });
    await test('布局/切换后旧图不再接收推送', async () => {
      const stale = tl.charts[0].chart;
      const feed = tl.charts[0].feed;
      tl.setLayout(1);
      await waitFor(() => tl.charts.length === 1 && tl.charts[0].chart.bars.length > 0, 30000);
      const n0 = stale.bars.length;
      await wait(1500);                       // 若旧连接仍活着，这里会收到 tick
      const ok = feed.closed === true && stale.bars.length === n0;
      return { pass: ok, info: `旧 feed.closed=${feed.closed} 旧图根数 ${n0} → ${stale.bars.length}` };
    });

    /* ------------------------------------------- 高频 tick */
    c = tl.charts[0].chart;
    await test('tick/同根高频更新不增长', () => {
      const a = tl.charts[0].chart;
      const n0 = a.bars.length;
      const last = a.bars[n0 - 1];
      const r0 = a.render;
      const o0 = a.renderOverlay;
      a.render = () => {};
      a.renderOverlay = () => {};
      for (let k = 0; k < 500; k += 1) {
        a.updateBar({ t: last.t, o: last.o, h: last.c * (1 + k * 1e-6), l: last.l, c: last.c * (1 + k * 1e-6), v: 1 });
      }
      a.render = r0;
      a.renderOverlay = o0;
      a.render();
      return { pass: a.bars.length === n0, info: `${n0} → ${a.bars.length} 根` };
    });
    await test('tick/回放中忽略实时推送', () => {
      const a = tl.charts[0].chart;
      a.startReplay(0.5);
      const n0 = a.bars.length;
      const last = a.bars[n0 - 1];
      a.updateBar({ t: last.t + 60, o: last.c, h: last.c, l: last.c, c: last.c, v: 1 });
      const ok = a.bars.length === n0;
      a.stopReplay();
      return { pass: ok, info: `回放中根数 ${n0} → ${a.bars.length}` };
    });

    /* ------------------------------------------- 渲染性能 */
    await test('渲染/连续 200 次重绘耗时可接受', () => {
      const a = tl.charts[0].chart;
      const t0 = performance.now();
      for (let k = 0; k < 200; k += 1) { a.render(); a.renderOverlay(); }
      const dt = performance.now() - t0;
      return { pass: dt < 6000, info: `200 帧 ${dt.toFixed(0)}ms（${(dt / 200).toFixed(2)}ms/帧）` };
    });

    /* ------------------------------------------- 尺寸抖动 */
    await test('尺寸/容器隐藏再显示可恢复', async () => {
      const a = tl.charts[0].chart;
      const cell = tl.charts[0].cell;
      const w0 = a.plotW;
      const h0 = a.plotH;
      cell.style.display = 'none';
      await wait(200);
      const hiddenW = a.plotW;                 // 应退化到最小尺寸而不是崩掉
      cell.style.display = '';
      // ResizeObserver 回调是异步的，轮询等待回填
      const ok = await waitFor(() => a.plotW > 0 && Math.abs(a.plotW - w0) < 3 && Math.abs(a.plotH - h0) < 3, 5000);
      return { pass: ok && hiddenW > 0, info: `原 ${w0}×${h0}，隐藏时 ${hiddenW}px，恢复 ${a.plotW}×${a.plotH}` };
    });

    /* ------------------------------------------- 收尾 */
    tl.setLayout(1);
    await waitFor(() => tl.charts.length === 1 && tl.charts[0].chart.bars.length > 100, 30000);

    const pass = R.filter((x) => x.pass).length;
    return { total: R.length, pass, fail: R.length - pass, failed: R.filter((x) => !x.pass) };
  } catch (e) {
    return { fatal: e.message, stack: String(e.stack || '').split('\n').slice(0, 5) };
  }
})();
