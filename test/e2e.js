/* 端到端冒烟脚本：注入指标与画线，验证渲染管线（供 TL_EVAL 使用） */
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    const tl = window.tradelens;
    if (!tl) throw new Error('tradelens 未启动');
    const c = tl.charts[0].chart;

    for (let i = 0; i < 80 && c.bars.length < 200; i += 1) await wait(200);
    if (c.bars.length < 200) throw new Error(`行情未就绪，bars=${c.bars.length}`);

    const steps = [];
    const run = (name, fn) => {
      try { fn(); steps.push(name + ':ok'); } catch (e) { steps.push(name + ':FAIL ' + e.message); throw e; }
    };

    run('addBOLL', () => c.addIndicator('BOLL'));
    run('addVOL', () => c.addIndicator('VOL'));
    run('addMACD', () => c.addIndicator('MACD'));

    const n = c.bars.length;
    run('drawTrend', () => c.drawings.add('trend', [
      { t: c.bars[n - 130].t, p: c.bars[n - 130].l },
      { t: c.bars[n - 24].t, p: c.bars[n - 24].h },
    ], '#2962ff'));
    run('drawFib', () => c.drawings.add('fib', [
      { t: c.bars[n - 70].t, p: c.bars[n - 70].h },
      { t: c.bars[n - 8].t, p: c.bars[n - 8].l },
    ], '#ab47bc'));

    c.hover = {
      x: c.plotW * 0.62,
      y: c.panes[0].top + c.panes[0].height * 0.42,
      index: Math.floor(c.viewCount * 0.62),
    };
    run('render', () => c.render());
    run('overlay', () => c.renderOverlay());
    await wait(500);
    return { bars: c.bars.length, panes: c.panes.length, steps };
  } catch (e) {
    return { error: e.message, stack: String(e.stack || '').split('\n').slice(0, 6).join(' | ') };
  }
})();
