/* 测试套件 3：尺寸自适应、极端数值、回放 UI、设置面板、DOM 级操作 */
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
    const grid = document.querySelector('#grid');
    let c = tl.charts[0].chart;
    if (!(await waitFor(() => c.bars.length > 200))) throw new Error('行情未就绪');

    /* -------------------------------------------------------- 尺寸自适应 */
    await test('尺寸/容器缩窄后画布跟随', async () => {
      const w0 = c.w;
      grid.style.width = '760px';
      const ok = await waitFor(() => c.w < w0 - 20, 4000);
      const w1 = c.w;
      grid.style.width = '';
      await waitFor(() => c.w > w1 + 20, 4000);
      return { pass: ok, info: `${w0} → ${w1} → ${c.w}` };
    });
    await test('尺寸/极窄容器不崩', async () => {
      grid.style.width = '320px';
      await wait(600);
      c.render();
      c.renderOverlay();
      const ok = c.w >= 220;
      grid.style.width = '';
      await wait(600);
      return { pass: ok, info: `w=${c.w}` };
    });
    await test('尺寸/双图各占一半', async () => {
      tl.setLayout(2);
      await waitFor(() => tl.charts.length === 2 && tl.charts.every((e) => e.chart.bars.length > 0), 15000);
      const ws = tl.charts.map((e) => e.chart.w);
      const diff = Math.abs(ws[0] - ws[1]);
      return { pass: ws.every((w) => w > 200) && diff < 4, info: ws.join(' / ') };
    });
    await test('尺寸/回到单图后宽度恢复', async () => {
      tl.setLayout(1);
      await waitFor(() => tl.charts.length === 1 && tl.charts[0].chart.bars.length > 0, 15000);
      c = tl.charts[0].chart;
      const w = c.w;
      const hostW = c.host.clientWidth;
      return { pass: Math.abs(w - hostW) < 2, info: `canvas=${w}, host=${hostW}` };
    });

    /* ---------------------------------------------------------- 极端数值 */
    await test('极端/跨度 1e-8~1e9 刻度稳定', () => {
      const backup = c.bars;
      const rows = [];
      for (let i = 0; i < 100; i += 1) {
        const p = 10 ** (-8 + (17 * i) / 99);
        rows.push({ t: backup[i].t, o: p, h: p * 1.001, l: p * 0.999, c: p, v: 1 });
      }
      c.setData(rows);
      const ticks = c._priceTicks(c.panes[0]);
      const finite = ticks.every((v) => Number.isFinite(v));
      c.setData(backup);
      return { pass: finite && ticks.length >= 2 && ticks.length <= 30, info: `${ticks.length} 个刻度` };
    });
    await test('极端/负价格区间不崩（价差合约）', () => {
      const backup = c.bars;
      c.setData(backup.slice(-50).map((b, i) => ({ ...b, o: -5 + i * 0.1, h: -4 + i * 0.1, l: -6 + i * 0.1, c: -5 + i * 0.1 })));
      c.render();
      const span = c.panes[0].scale.max - c.panes[0].scale.min;
      c.setData(backup);
      return { pass: span > 0 && Number.isFinite(span) };
    });
    await test('极端/NaN 价格不污染坐标', () => {
      const backup = c.bars;
      const rows = backup.slice(-50).map((b) => ({ ...b }));
      rows[10] = { ...rows[10], h: NaN, c: NaN };
      c.setData(rows);
      const lo = c.panes[0].scale.min;
      const hi = c.panes[0].scale.max;
      c.setData(backup);
      return { pass: Number.isFinite(lo) && Number.isFinite(hi) && hi > lo, info: `${lo} ~ ${hi}` };
    });
    await test('极端/空指标数据不崩', () => {
      const inst = c.addIndicator('MA', { length: 500 });
      c.render();
      c.removeIndicator(inst.key);
      return { pass: true };
    });

    /* ------------------------------------------------------------ 回放 UI */
    await test('回放UI/按钮驱动播放暂停', async () => {
      document.querySelector('#btnReplay').click();
      await wait(600);
      const bar = document.querySelector('#replayBar');
      const shown = bar.classList.contains('show');
      document.querySelector('#rpPlay').click();
      await wait(700);
      const playing = c.replay.playing;
      document.querySelector('#rpPlay').click();
      await wait(300);
      const paused = !c.replay.playing;
      document.querySelector('#rpStep').click();
      await wait(200);
      const stepped = c.replay.index;
      document.querySelector('#rpExit').click();
      await wait(1200);
      return { pass: shown && playing && paused && stepped > 0, info: `shown=${shown}, play=${playing}, pause=${paused}, idx=${stepped}` };
    });
    await test('回放UI/退出后恢复实时数据', async () => {
      const ok = await waitFor(() => !c.replay.active && c.bars.length > 200, 15000);
      return { pass: ok, info: `bars=${c.bars.length}` };
    });

    /* -------------------------------------------------------- 指标 DOM 操作 */
    await test('DOM/指标弹层删除按钮生效', async () => {
      document.querySelector('#btnIndicators').click();
      await wait(300);
      // 先加一个。顶部的「添加标的」（对比入口）与「Pine 编辑器」都不是指标，
      // 真正的指标列表从「添加指标」分组下面才开始
      const firstAdd = [...document.querySelectorAll('#indicatorPopover .pop-item')]
        .find((x) => !x.classList.contains('pop-compare') && !x.classList.contains('pop-pine'));
      firstAdd.click();
      await wait(400);
      const n1 = c.indicators.length;
      const del = [...document.querySelectorAll('#indicatorPopover .pop-item .acts button')]
        .find((b) => b.getAttribute('title') === '删除');
      if (del) del.click();
      await wait(400);
      const n2 = c.indicators.length;
      document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      return { pass: n1 > 0 && n2 === n1 - 1, info: `${n1} → ${n2}` };
    });

    /* ------------------------------------------------------- 设置面板切源 */
    await test('设置/切到 Gate 后图表重载', async () => {
      document.querySelector('#btnTheme').click();
      await wait(300);
      const selects = [...document.querySelectorAll('#paramsPopover select')];
      const sel = selects[selects.length - 1];
      sel.value = 'gate';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      const ok = await waitFor(() => c.bars.length > 100 && document.querySelector('#srcText').textContent === 'Gate', 20000);
      document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      return { pass: ok, info: `${document.querySelector('#srcText').textContent} / ${c.bars.length} 根` };
    });
    await test('设置/切回 Binance', async () => {
      document.querySelector('#btnTheme').click();
      await wait(300);
      const selects = [...document.querySelectorAll('#paramsPopover select')];
      const sel = selects[selects.length - 1];
      sel.value = 'binance';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      // 数据源标签是展示文案（Binance / Gate / 股票），大小写不作为契约
      const ok = await waitFor(() => document.querySelector('#srcText').textContent.toUpperCase() === 'BINANCE' && c.bars.length > 100, 20000);
      document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      return { pass: ok, info: `${document.querySelector('#srcText').textContent} / ${c.bars.length} 根` };
    });

    /* ------------------------------------------------------------ 稳定性 */
    await test('稳定/连续 200 次缩放平移无异常', () => {
      for (let i = 0; i < 200; i += 1) {
        c.timeScale.zoomAt(200 + (i % 300), i % 2 ? 1.1 : 0.9);
        c.timeScale.panPixels(i % 2 ? 15 : -15);
      }
      c.render();
      c.resetView();
      return { pass: Number.isFinite(c.timeScale.barSpacing) };
    });
    await test('稳定/反复开关指标 50 次', () => {
      for (let i = 0; i < 50; i += 1) {
        const inst = c.addIndicator(i % 2 ? 'RSI' : 'MACD');
        c.removeIndicator(inst.key);
      }
      return { pass: c.indicators.length === 0 && c.panes.length === 1, info: `panes=${c.panes.length}` };
    });

    const pass = R.filter((x) => x.pass).length;
    return { total: R.length, pass, fail: R.length - pass, failed: R.filter((x) => !x.pass) };
  } catch (e) {
    return { fatal: e.message, stack: String(e.stack || '').split('\n').slice(0, 5) };
  }
})();
