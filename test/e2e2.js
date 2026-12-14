/* 冒烟脚本 2：深色主题 + 四图布局 + 回放 + 指标弹层 */
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const out = { steps: [] };
  const step = (name, fn) => {
    try { fn(); out.steps.push(`${name}:ok`); } catch (e) { out.steps.push(`${name}:FAIL ${e.message}`); }
  };
  try {
    const tl = window.tradelens;
    if (!tl) throw new Error('tradelens 未启动');
    await wait(1500);

    step('dark', () => {
      tl.state.theme = 'dark';
      document.body.classList.add('theme-dark');
      tl.charts.forEach((e) => e.chart.setTheme('dark'));
    });

    step('layout4', () => tl.setLayout(4));

    for (let i = 0; i < 60; i += 1) {
      if (tl.charts.length === 4 && tl.charts.every((e) => e.chart.bars.length > 100)) break;
      await wait(250);
    }
    out.charts = tl.charts.length;
    out.bars = tl.charts.map((e) => e.chart.bars.length);

    step('ind1', () => tl.charts[1].chart.addIndicator('VOL'));
    step('ind2', () => tl.charts[2].chart.addIndicator('RSI'));
    step('ind3', () => tl.charts[3].chart.addIndicator('MACD'));
    step('replay', () => {
      tl.charts[0].chart.startReplay(0.55);
      tl.charts[0].chart.replayStep(6);
    });
    step('popover', () => document.querySelector('#btnIndicators').click());
    await wait(900);
    return out;
  } catch (e) {
    out.error = e.message;
    out.stack = String(e.stack || '').split('\n').slice(0, 5).join(' | ');
    return out;
  }
})();
