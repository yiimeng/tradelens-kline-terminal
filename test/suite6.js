/* 测试套件 6：多图隔离深度、历史连续左拉、回放与指标叠加、价格尺复位 */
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
  // 断言时间序列严格递增且无重复
  const monotonic = (bars) => {
    for (let i = 1; i < bars.length; i += 1) if (bars[i].t <= bars[i - 1].t) return i;
    return -1;
  };
  // 造一段早于现有数据的合成 K 线
  const synth = (chart, n) => {
    const first = chart.bars[0];
    const step = chart.bars.length > 1 ? chart.bars[1].t - chart.bars[0].t : 3600;
    const out = [];
    for (let k = n; k >= 1; k -= 1) {
      const t = first.t - k * step;
      out.push({ t, o: first.o, h: first.h * 1.001, l: first.l * 0.999, c: first.c, v: first.v });
    }
    return out;
  };

  try {
    const tl = window.tradelens;
    if (!tl) throw new Error('tradelens 未启动');
    let c = tl.charts[0].chart;
    if (!(await waitFor(() => c.bars.length > 200))) throw new Error('行情未就绪');

    /* ------------------------------------------------ 四图实例隔离 */
    tl.setLayout(4);
    if (!(await waitFor(() => tl.charts.length === 4 && tl.charts.every((e) => e.chart.bars.length > 0), 30000))) {
      throw new Error('四图未就绪');
    }
    await test('四图/实例对象互不共享', () => {
      const cs = tl.charts.map((e) => e.chart);
      const uniq = (f) => new Set(cs.map(f)).size === 4;
      const ok = uniq((x) => x) && uniq((x) => x.timeScale) && uniq((x) => x.drawings)
        && uniq((x) => x.panes[0].scale) && uniq((x) => x.bars);
      return { pass: ok, info: `panes=${cs.map((x) => x.panes.length).join('/')}` };
    });
    await test('四图/各自周期互不干扰', async () => {
      // 在 slot2 上切 4h，其余图应保持原周期
      const cell = tl.charts[2].cell;
      cell.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true, pointerId: 21, pointerType: 'mouse', clientX: 3, clientY: 3,
      }));
      await wait(150);
      const before = tl.charts.map((e) => e.chart.interval);
      tl.applyInterval('4h');
      const ok = await waitFor(() => tl.charts[2].chart.interval === '4h'
        && tl.charts[2].chart.bars.length > 50, 30000);
      const after = tl.charts.map((e) => e.chart.interval);
      const others = [0, 1, 3].every((i) => after[i] === before[i]);
      return { pass: ok && others && tl.state.active === 2, info: `${before.join(',')} → ${after.join(',')}` };
    });

    /* ------------------------------------------------ 画线隔离与持久化 */
    await test('画线/多图之间互不可见', () => {
      const a = tl.charts[0].chart;
      const b = tl.charts[1].chart;
      a.drawings.clear();
      b.drawings.clear();
      const p = a.bars[a.bars.length - 5].c;
      a.drawings.add('hline', [{ t: a.bars[a.bars.length - 5].t, p }]);
      return { pass: a.drawings.items.length === 1 && b.drawings.items.length === 0,
        info: `图0=${a.drawings.items.length} 图1=${b.drawings.items.length}` };
    });
    await test('画线/切换布局后按品种周期恢复', async () => {
      const a = tl.charts[0].chart;
      const sym = a.symbol;
      const tf = a.interval;
      const n0 = a.drawings.items.length;
      tl.setLayout(1);
      await waitFor(() => tl.charts.length === 1 && tl.charts[0].chart.bars.length > 50, 30000);
      tl.setLayout(4);
      await waitFor(() => tl.charts.length === 4 && tl.charts[0].chart.bars.length > 50, 30000);
      const back = tl.charts[0].chart;
      const ok = back.symbol === sym && back.interval === tf && back.drawings.items.length === n0;
      return { pass: ok, info: `${back.symbol}/${back.interval} 画线 ${back.drawings.items.length}/${n0}` };
    });
    await test('画线/序列化往返坐标一致', () => {
      const a = tl.charts[0].chart;
      a.drawings.clear();
      const b1 = a.bars[a.bars.length - 40];
      const b2 = a.bars[a.bars.length - 10];
      a.drawings.add('trend', [{ t: b1.t, p: b1.l }, { t: b2.t, p: b2.h }]);
      const snap = JSON.parse(JSON.stringify(a.drawings.serialize()));
      a.drawings.clear();
      a.drawings.load(snap);
      const { t2x, p2y } = a.ctxHelpers();
      const it = a.drawings.items[0];
      const d = Math.abs(t2x(it.pts[0].t) - t2x(snap[0].pts[0].t))
        + Math.abs(p2y(it.pts[1].p) - p2y(snap[0].pts[1].p));
      return { pass: a.drawings.items.length === 1 && d < 0.01, info: `偏差 ${d.toFixed(4)}px` };
    });

    /* ------------------------------------------------ 历史连续左拉 */
    c = tl.charts[0].chart;
    await test('历史/真实左拉能取到更早K线', async () => {
      const n0 = c.bars.length;
      const t0 = c.bars[0].t;
      await c.onNeedHistory();
      await wait(200);
      const ok = c.bars.length > n0 && c.bars[0].t < t0 && monotonic(c.bars) < 0;
      return { pass: ok, info: `${n0} → ${c.bars.length} 根，最旧 ${new Date(c.bars[0].t * 1000).toISOString().slice(0, 16)}` };
    });
    await test('历史/连续两次左拉无重复无乱序', async () => {
      const n1 = c.bars.length;
      await c.onNeedHistory();
      await wait(150);
      await c.onNeedHistory();
      await wait(200);
      const bad = monotonic(c.bars);
      return { pass: bad < 0 && c.bars.length >= n1, info: `${n1} → ${c.bars.length} 根${bad < 0 ? '' : `，第 ${bad} 根乱序`}` };
    });
    await test('历史/prepend 后视口像素不漂移', () => {
      const a = tl.charts[0].chart;
      const anchorT = a.bars[a.bars.length - 30].t;
      const { t2x } = a.ctxHelpers();
      const x0 = t2x(anchorT);
      a.prepend(synth(a, 120));
      const x1 = t2x(anchorT);
      return { pass: Math.abs(x1 - x0) < 0.6, info: `${x0.toFixed(1)} → ${x1.toFixed(1)}（Δ ${(x1 - x0).toFixed(2)}px）` };
    });
    await test('历史/prepend 后指标长度同步', () => {
      const a = tl.charts[0].chart;
      const ind = a.addIndicator('RSI');
      a.prepend(synth(a, 60));
      const series = a.compiled.find((x) => x.key === ind.key).series[0];
      const lead = series.values.findIndex((v) => v !== null);
      const okLen = series.values.length === a.bars.length;
      const okLead = lead === 14; // RSI(14) 第 15 根才有值
      a.removeIndicator(ind.key);
      return { pass: okLen && okLead, info: `len ${series.values.length}/${a.bars.length}，前导 null ${lead}` };
    });
    await test('历史/加载中不重复发起请求', () => {
      const a = tl.charts[0].chart;
      let calls = 0;
      const orig = a.onNeedHistory;
      a.onNeedHistory = async () => { calls += 1; };
      a._loadingHistory = false;
      a._noMoreHistory = false;
      a._historyBackoffUntil = 0;
      // 触发条件是「左边缘离最早一根不到 80 根」，所以拖到最左来满足它
      a.timeScale.rightOffset = -99999;
      a.timeScale.clampOffset();
      a._maybeLoadHistory();     // 第一次应发起
      a._maybeLoadHistory();     // 第二次被 _loadingHistory 挡住
      a._maybeLoadHistory();
      a.onNeedHistory = orig;
      a.timeScale.rightOffset = 0;
      a._loadingHistory = false;
      a._noMoreHistory = false;
      a._historyBackoffUntil = 0;
      return { pass: calls === 1, info: `触发 ${calls} 次（期望 1）` };
    });

    await test('历史/数据源到底后不再重复请求（_noMoreHistory）', async () => {
      const a = tl.charts[0].chart;
      let calls = 0;
      const orig = a.onNeedHistory;
      a.onNeedHistory = async () => { calls += 1; return []; };   // 空数组 = 没有更早的了
      a._loadingHistory = false;
      a._noMoreHistory = false;
      a._historyBackoffUntil = 0;
      a.timeScale.rightOffset = -99999;
      a.timeScale.clampOffset();
      a._maybeLoadHistory();
      a.onNeedHistory = orig;
      a.timeScale.rightOffset = 0;
      await new Promise((r) => setTimeout(r, 30));
      a._loadingHistory = false;
      a._historyBackoffUntil = 0;
      return { pass: a._noMoreHistory === true && calls === 1, info: `拉过 ${calls} 次，已标记到底=${a._noMoreHistory}` };
    });

    /* ------------------------------------------------ 回放 + 指标叠加 */
    let replayIndKey = null;
    await test('回放/未来K线不参与价格范围', () => {
      const a = tl.charts[0].chart;
      replayIndKey = a.addIndicator('MACD').key;
      a.startReplay(0.4);
      const okView = a.replay.active && a.viewCount === a.replay.index && a.replay.index < a.bars.length;

      // 把未来K线价格放大 50 倍：若自动缩放范围泄漏了未来数据，
      // 可见区间的 K 线会被压扁到画布底部
      const s = a.panes[0].scale;
      s.resetAuto();
      const saved = [];
      for (let i = a.viewCount; i < a.bars.length; i += 1) {
        saved.push(a.bars[i]);
        a.bars[i] = { ...a.bars[i], h: a.bars[i].h * 50, l: a.bars[i].l * 0.5 };
      }
      a.render();
      const vr = a.timeScale.visibleRange();
      let hi = -Infinity;
      for (let i = Math.max(0, vr.from); i <= Math.min(a.viewCount - 1, vr.to); i += 1) {
        if (a.bars[i].h > hi) hi = a.bars[i].h;
      }
      const maxSeen = s.max;
      const leak = maxSeen > hi * 1.5;

      // 还原
      let k = 0;
      for (let i = a.viewCount; i < a.bars.length; i += 1) a.bars[i] = saved[k++];
      s.resetAuto();
      a.render();

      const series = a.compiled.find((x) => x.key === replayIndKey).series[0];
      const okLen = series.values.length === a.bars.length;
      return { pass: okView && !leak && okLen,
        info: `index=${a.replay.index} 价格上限=${maxSeen.toFixed(2)} 可见最高=${hi.toFixed(2)} 泄漏=${leak}` };
    });
    await test('回放/单步推进不越界', () => {
      const a = tl.charts[0].chart;
      const i0 = a.replay.index;
      a.replayStep(1);
      const i1 = a.replay.index;
      for (let k = 0; k < 20; k += 1) a.replayStep(500);   // 反复向上顶
      const top = a.replay.index;
      for (let k = 0; k < 20; k += 1) a.replayStep(-500);  // 反复向下顶
      const floor = a.replay.index;
      return { pass: i1 === i0 + 1 && top === a.bars.length && floor === 10,
        info: `${i0}→${i1}，上限 ${top}/${a.bars.length}，下限 ${floor}` };
    });
    await test('回放/进度条可拖动跳转（seekReplay 按比例定位）', () => {
      const a = tl.charts[0].chart;
      a.startReplay(0.4);
      const total = a.bars.length;
      a.seekReplay(total * 0.8);
      const at80 = a.replay.index;
      a.seekReplay(0);                       // 拖到最左：夹到第 10 根
      const floor = a.replay.index;
      a.seekReplay(total + 500);             // 拖过最右：夹到最后一根
      const top = a.replay.index;
      a.seekReplay(total * 0.5);
      const mid = a.replay.index;
      return {
        pass: at80 === Math.round(total * 0.8) && floor === 10 && top === total && mid === Math.round(total * 0.5),
        info: `80%→${at80}，最左 ${floor}，最右 ${top}/${total}，50%→${mid}`,
      };
    });

    await test('回放/拖动跳转后视口跟着走（viewCount = index）', () => {
      const a = tl.charts[0].chart;
      a.seekReplay(a.bars.length * 0.3);
      const ok = a.viewCount === a.replay.index;
      const vr = a.timeScale.visibleRange();
      return { pass: ok && vr.to <= a.replay.index, info: `index=${a.replay.index} 可见 ${vr.from}~${vr.to}` };
    });

    await test('回放/期间禁止拉取历史', () => {
      const a = tl.charts[0].chart;
      let calls = 0;
      const orig = a.onNeedHistory;
      a.onNeedHistory = async () => { calls += 1; };
      a._loadingHistory = false;
      a.timeScale.rightOffset = a.bars.length;
      a._maybeLoadHistory();
      a.onNeedHistory = orig;
      a.timeScale.rightOffset = 0;
      return { pass: a.replay.active && calls === 0, info: `回放中触发 ${calls} 次` };
    });
    await test('回放/不影响其它图表', () => {
      const a = tl.charts[0].chart;
      const b = tl.charts[1].chart;
      const n1 = b.bars.length;
      const v1 = b.viewCount;
      return { pass: !b.replay.active && b.bars.length === n1 && b.viewCount === v1 && a.replay.active,
        info: `图1 replay=${b.replay.active} viewCount=${b.viewCount}` };
    });
    await test('回放/停止后恢复实时视图', () => {
      const a = tl.charts[0].chart;
      a.stopReplay();
      const vr = a.timeScale.visibleRange();
      const ok = !a.replay.active && a.viewCount === a.bars.length && vr.to >= a.bars.length - 2;
      if (replayIndKey) a.removeIndicator(replayIndKey);
      replayIndKey = null;
      return { pass: ok, info: `viewCount=${a.viewCount} bars=${a.bars.length} 右端索引=${vr.to}` };
    });

    /* ------------------------------------------------ 指标因果性（无未来函数） */
    await test('指标/无未来函数（截断等值）', () => {
      const a = tl.charts[0].chart;
      const full = a.bars.slice();
      const key = a.addIndicator('MACD').key;
      const vals = () => (a.compiled.find((x) => x.key === key) || { series: [{ values: [] }] })
        .series[0].values.slice();
      const vFull = vals();
      const cut = Math.min(500, full.length - 1);
      a.setData(full.slice(0, cut + 1));
      const vCut = vals();
      a.setData(full);
      const vBack = vals();
      a.removeIndicator(key);
      let maxDiff = 0;
      for (let i = 0; i <= cut; i += 1) {
        const x = vFull[i];
        const y = vCut[i];
        if (x === null || y === null) { if (x !== y) maxDiff = Infinity; continue; }
        maxDiff = Math.max(maxDiff, Math.abs(x - y));
      }
      const ok = maxDiff < 1e-9 && vBack.length === full.length && vFull.length === full.length;
      return { pass: ok, info: `截断 ${cut + 1}/${full.length} 根，最大偏差 ${maxDiff}` };
    });

    /* ------------------------------------------------ 价格尺复位 */
    await test('价格尺/手动缩放后退出自动', () => {
      const a = tl.charts[0].chart;
      const s = a.panes[0].scale;
      s.resetAuto();
      a.render();
      const auto0 = s.auto;
      s.zoomAt(a.plotH / 2, 1.2);
      return { pass: auto0 === true && s.auto === false, info: `reset 后 ${auto0}，缩放后 ${s.auto}` };
    });
    await test('价格尺/重置后重新包住高低点', () => {
      const a = tl.charts[0].chart;
      const s = a.panes[0].scale;
      s.resetAuto();
      a.render();
      const vr = a.timeScale.visibleRange();
      let lo = Infinity;
      let hi = -Infinity;
      for (let i = Math.max(0, vr.from); i <= Math.min(a.bars.length - 1, vr.to); i += 1) {
        lo = Math.min(lo, a.bars[i].l);
        hi = Math.max(hi, a.bars[i].h);
      }
      const yTop = s.v2y(hi);
      const yBot = s.v2y(lo);
      const ok = yTop > -2 && yBot < a.plotH + 2 && yTop < yBot;
      return { pass: ok, info: `高 ${yTop.toFixed(1)}px / 低 ${yBot.toFixed(1)}px / 高区 ${a.plotH}px` };
    });

    /* ------------------------------------------------ 收尾 */
    tl.setLayout(1);
    await waitFor(() => tl.charts.length === 1 && tl.charts[0].chart.bars.length > 100, 30000);
    c = tl.charts[0].chart;
    c.drawings.clear();
    c.stopReplay();

    const pass = R.filter((x) => x.pass).length;
    return { total: R.length, pass, fail: R.length - pass, failed: R.filter((x) => !x.pass) };
  } catch (e) {
    return { fatal: e.message, stack: String(e.stack || '').split('\n').slice(0, 5) };
  }
})();
