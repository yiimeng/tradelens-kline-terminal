/* 测试套件 17：买卖点不画三角，只用横虚线表达价位
 *
 * 用户明确要求「不要用倒三角表示买卖点，只保留横虚线就可以了」。
 * _drawStrategyMarks 里所有三角 / 层号数字绘制已整体删除；
 * 保留的是：
 *   - 回测：每层买入价 / 持仓均价 / 止盈价的轮内水平虚线（_strategyPriceLines）
 *   - 实盘：常驻挂单横线 + 价签（_strategyOrderMarks，由 _drawStrategyOrders 画）
 * _strategyMarkDraws 恒为空，供断言「确实没有再画任何买卖点标记」。
 *
 * 用法：TL_EVAL=test/suite17.js electron .
 */
(async () => {
  const R = [];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (fn, ms = 30000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { if (fn()) return true; } catch { /* retry */ }
      await wait(120);
    }
    return false;
  };
  const ok = (name, pass, info = '') => R.push({ name, pass: !!pass, info });
  const $ = (s) => document.querySelector(s);

  const tl = window.tradelens;
  try {
    tl.switchMarket('crypto');
    tl.setLayout(1);
    tl.applySymbol('BTCUSDT');
    tl.applyInterval('1h');
    await waitFor(() => tl.charts.length === 1 && tl.charts[0].chart.bars.length >= 200, 40000);
    tl.strategy.open();
    tl.strategy.setMode('live');
    // 共用 profile：先清掉前面套件留下的策略单
    for (let guard = 0; guard < 20 && tl.strategy.getOrders().length; guard += 1) {
      const b = document.querySelector('.sp-oc-acts .sp-oc-btn.del');
      if (!b) break;
      b.click();
      await wait(100);
      const yes = document.querySelector('.sp-confirm-acts .sp-edit-btn.danger');
      if (yes) yes.click();
      await wait(140);
    }
    if (tl.strategy.getOrders().length) throw new Error('清场失败：仍有策略单残留');

    tl.strategy.createOrder();
    const o = tl.strategy.getOrders().slice(-1)[0];
    const c = tl.charts[0].chart;
    if (!o) throw new Error('策略单没创建出来');

    // 连续把 4 档加仓单标记「已触发」：制造同根 K 线多档成交（旧版最容易糊成一团的场景）
    const done = [];
    for (const l of [2, 3, 4, 5]) {
      const r = tl.strategy.markAddFilled(o.id, l);
      if (r.ok) done.push(l);
    }
    await wait(150);
    ok('前置：首单 + 4 档买入成交记在同一根 K 线',
      done.length === 4 && o.fills.filter((f) => f.type === 'buy' && f.i === o.lastIndex).length === 5,
      `done=${done.join(',')} buys=${o.fills.filter((f) => f.type === 'buy').length}`);

    tl.strategy.apply();
    c.render();
    await wait(120);
    const draws = Array.isArray(c._strategyMarkDraws) ? c._strategyMarkDraws : [];
    const orderLines = Array.isArray(c._strategyOrderMarks) ? c._strategyOrderMarks : [];
    const priceLines = Array.isArray(c._strategyPriceLines) ? c._strategyPriceLines : [];
    ok('实盘：完全没有买卖点三角 / 层号标记', draws.length === 0, `draws=${draws.length}`);
    ok('实盘：常驻挂单横虚线仍在（加仓线 + 止盈线 + 价签）',
      orderLines.length > 0 && orderLines.some((m) => m.kind === 'add')
      && orderLines.some((m) => m.kind === 'tp'),
      `lines=${orderLines.length} kinds=${[...new Set(orderLines.map((m) => m.kind))].join(',')}`);
    ok('实盘：不叠加回测那种轮内虚线（既有口径）', priceLines.length === 0,
      `priceLines=${priceLines.length}`);

    // 切回回测：轮内水平虚线要保留，三角依然不能有
    tl.strategy.setMode('backtest');
    const ready = await waitFor(() => {
      const r = tl.strategy.getResult();
      return r && Array.isArray(r.marks) && r.marks.length > 0;
    }, 20000);
    c.render();
    await wait(120);
    const btDraws = Array.isArray(c._strategyMarkDraws) ? c._strategyMarkDraws : [];
    const btPrice = Array.isArray(c._strategyPriceLines) ? c._strategyPriceLines : [];
    ok('回测：轮内水平虚线仍在（买入价 / 均价 / 止盈价）',
      ready && btPrice.length > 0 && btPrice.some((l) => l.kind === 'buy'),
      `ready=${ready} lines=${btPrice.length} kinds=${[...new Set(btPrice.map((l) => l.kind))].join(',')}`);
    ok('回测：同样没有任何三角标记', btDraws.length === 0, `draws=${btDraws.length}`);
  } catch (e) {
    ok('执行过程无异常', false, 'EXCEPTION: ' + (e && e.message ? e.message : e));
  }
  const pass = R.filter((x) => x.pass).length;
  return { total: R.length, pass, fail: R.length - pass, failed: R.filter((x) => !x.pass) };
})();
