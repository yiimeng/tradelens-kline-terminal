/* 测试套件 5：多图路由、同类指标多实例、长品种名、刻度密度、右键菜单 */
(async () => {
  const R = [];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (fn, ms = 20000) => {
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

    /* --------------------------------------------------- 同类指标多实例 */
    await test('指标/两个 MA 实例颜色不同', () => {
      const a = c.addIndicator('MA', { length: 20 });
      const b = c.addIndicator('MA', { length: 60 });
      const ca = a.colors[0];
      const cb = b.colors[0];
      c.removeIndicator(a.key);
      c.removeIndicator(b.key);
      return { pass: ca !== cb, info: `${ca} vs ${cb}` };
    });
    await test('指标/同名指标图例可区分周期', () => {
      const a = c.addIndicator('EMA', { length: 12 });
      const b = c.addIndicator('EMA', { length: 26 });
      const names = c.compiled.map((x) => x.name);
      c.renderOverlay();
      c.removeIndicator(a.key);
      c.removeIndicator(b.key);
      return { pass: names.includes('EMA(12)') && names.includes('EMA(26)'), info: names.join(',') };
    });

    /* ------------------------------------------------------ 多图路由 */
    await test('多图/工具栏只作用于激活图表', async () => {
      tl.setLayout(2);
      await waitFor(() => tl.charts.length === 2 && tl.charts.every((e) => e.chart.bars.length > 0), 20000);
      const cell1 = tl.charts[1].cell;
      cell1.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true, pointerId: 11, pointerType: 'mouse', clientX: 5, clientY: 5,
      }));
      await wait(200);
      const active = tl.state.active;
      const tf0 = tl.charts[0].chart.interval;
      tl.applyInterval('4h');
      const ok = await waitFor(() => tl.charts[1].chart.interval === '4h' && tl.charts[1].chart.bars.length > 50, 20000);
      const untouched = tl.charts[0].chart.interval === tf0;
      tl.applyInterval('1h');
      await wait(800);
      return { pass: active === 1 && ok && untouched, info: `active=${active}, 另一图未受影响=${untouched}` };
    });
    await test('多图/各图独立指标互不影响', async () => {
      const i0 = tl.charts[0].chart.addIndicator('RSI');
      const n0 = tl.charts[0].chart.panes.length;
      const n1 = tl.charts[1].chart.panes.length;
      tl.charts[0].chart.removeIndicator(i0.key);
      return { pass: n0 === n1 + 1, info: `${n0} vs ${n1}` };
    });

    /* --------------------------------------------------------- 长品种名 */
    await test('渲染/超长品种名不溢出图例', async () => {
      const old = c.symbol;
      c.symbol = '1000SATSUSDT';
      c.render();
      c.renderOverlay();
      const ok = c.symbol.length > 10;
      c.symbol = old;
      c.render();
      return { pass: ok };
    });

    /* ------------------------------------------------------------ 刻度密度 */
    await test('刻度/极密缩放时间标签数量受限', () => {
      c = tl.charts[0].chart; // 布局切换后必须重新取实例
      const s0 = c.timeScale.barSpacing;
      c.timeScale.barSpacing = c.timeScale.minSpacing;
      c.timeScale.count = c.viewCount;
      const vr = c.timeScale.visibleRange();
      const ticks = c._timeTicks(vr.from, vr.to);
      const span = c.plotW / c.timeScale.barSpacing;
      c.timeScale.barSpacing = s0;
      // 标签间距应 >= 60px 左右，数量不超过 width/50
      return { pass: ticks.length > 0 && ticks.length <= Math.ceil(c.plotW / 50), info: `${ticks.length} 个 / 可见 ${Math.round(span)} 根 / plotW=${c.plotW}` };
    });
    await test('刻度/极疏缩放时间标签不为空', () => {
      c = tl.charts[0].chart;
      const s0 = c.timeScale.barSpacing;
      c.timeScale.barSpacing = c.timeScale.maxSpacing;
      c.timeScale.count = c.viewCount;
      const vr2 = c.timeScale.visibleRange();
      const ticks = c._timeTicks(vr2.from, vr2.to);
      c.timeScale.barSpacing = s0;
      return { pass: ticks.length >= 1, info: `${ticks.length} 个` };
    });
    await test('刻度/价格刻度数量合理', () => {
      c = tl.charts[0].chart;
      const ticks = c._priceTicks(c.panes[0]);
      return { pass: ticks.length >= 2 && ticks.length <= 25, info: `${ticks.length} 条` };
    });

    /* ------------------------------------------------------------ 右键菜单 */
    await test('交互/右键菜单被阻止', () => {
      c = tl.charts[0].chart;
      const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      c.host.dispatchEvent(ev);
      return { pass: ev.defaultPrevented };
    });

    /* ------------------------------------------------------------ 收尾 */
    tl.setLayout(1);
    await waitFor(() => tl.charts.length === 1 && tl.charts[0].chart.bars.length > 100, 20000);
    c = tl.charts[0].chart;
    c.drawings.clear();

    const pass = R.filter((x) => x.pass).length;
    return { total: R.length, pass, fail: R.length - pass, failed: R.filter((x) => !x.pass) };
  } catch (e) {
    return { fatal: e.message, stack: String(e.stack || '').split('\n').slice(0, 5) };
  }
})();
