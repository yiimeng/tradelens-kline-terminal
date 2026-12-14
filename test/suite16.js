/* 测试套件 16：实盘策略单的「删除确认 / 挂单槽位 / 删除与恢复加仓挂单」
 *
 * 三组场景共用一个会话（顺序执行，后一组用前一组留下的单）：
 *   A 删除策略单必须二次确认（取消 / Esc / 点遮罩都不删，确认才删）
 *   B 手工「已触发」不能在列表最底下补出新档（本轮槽位冻结）
 *   C 「本单成交」里的加仓挂单可删除（撤单、原位占位）与恢复
 * 用独立 profile、排在所有套件最后，不污染其它套件的初始状态。
 * 用法：TL_EVAL=test/suite16.js electron .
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
  const $$ = (s) => [...document.querySelectorAll(s)];

  const tl = window.tradelens;
  try {
    tl.switchMarket('crypto');
    tl.setLayout(1);
    tl.applySymbol('BTCUSDT');
    tl.applyInterval('1h');
    await waitFor(() => tl.charts.length === 1 && tl.charts[0].chart.bars.length >= 200, 40000);
    tl.strategy.open();
    tl.strategy.setMode('live');
    // run-all 的所有套件共用一个 profile：suite9 会留下 2 张策略单。
    // 先走真实 UI 把它们删干净，否则 A 组「已创建 2 张」的前置会变成 4 张。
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

    /* ------------------------- A 删除策略单：二次确认 ------------------------- */
    tl.strategy.createOrder();
    tl.strategy.createOrder();
    const count = () => tl.strategy.getOrders().length;
    const delBtn = (i) => $$('.sp-oc-acts .sp-oc-btn.del')[i];
    const pop = () => $('.sp-confirm-backdrop');
    const clickDel = async () => { delBtn(0).click(); await wait(120); };
    ok('A1 前置：已创建 2 张实盘策略单', count() === 2 && $$('.sp-oc-acts .sp-oc-btn.del').length === 2,
      `count=${count()}`);

    await clickDel();
    ok('A2 点「删除」弹出确认框，此刻并没有删掉单',
      !!pop() && /删除策略单/.test(pop().textContent) && count() === 2,
      pop() ? pop().textContent.replace(/\s+/g, ' ').slice(0, 120) : 'no popup');
    ok('A3 确认框列出要删的单（编号 / 标的 / 周期 / 持仓）',
      !!pop() && /BTCUSDT/.test(pop().textContent) && /1h/.test(pop().textContent)
      && /层持仓/.test(pop().textContent), pop() ? pop().textContent.replace(/\s+/g, ' ') : '');

    $('.sp-confirm-acts .sp-edit-btn:not(.danger)').click();
    await wait(100);
    ok('A4 点「取消」：弹窗关闭、单还在', !pop() && count() === 2, `count=${count()}`);

    await clickDel();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await wait(100);
    ok('A5 按 Esc：弹窗关闭、单还在', !pop() && count() === 2, `count=${count()}`);

    await clickDel();
    pop().dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    await wait(100);
    ok('A6 点遮罩空白：弹窗关闭、单还在', !pop() && count() === 2, `count=${count()}`);

    await clickDel();
    $('.sp-confirm-acts .sp-edit-btn.danger').click();
    await wait(180);
    ok('A7 点「确认删除」：只剩 1 张单且编号重排为 1',
      !pop() && count() === 1 && tl.strategy.getOrders()[0].no === 1,
      `count=${count()} / ${JSON.stringify(tl.strategy.getOrders().map((o) => o.no))}`);

    /* ------------------- B 手工「已触发」不往底部补新档 ------------------- */
    tl.strategy.setParams({ maxLayers: 30 });   // 超过 24 档才能观察是否补挂
    tl.strategy.createOrder();
    const o = tl.strategy.getOrders().slice(-1)[0];
    const layers = () => o.orders.filter((x) => x.kind === 'add').map((x) => x.layer);
    const domSides = () => $$('.sp-trade.pending .side').map((s) => s.textContent);
    const n0 = layers().length;
    const cap0 = Math.max(...layers());
    ok('B1 创建后预挂 24 档、最大层号 25', n0 === 24 && cap0 === 25,
      `${n0} 档 / 最大 ${cap0}`);

    const mark = async (layer) => {
      const row = $$('.sp-trade.pending').find((r) => new RegExp(`加仓${layer}\\b`).test(
        (r.querySelector('.side') || {}).textContent || ''));
      if (!row) throw new Error(`找不到加仓${layer}挂单行`);
      row.querySelector('.sp-trade-edit').click();
      await waitFor(() => $('.sp-edit-pop input[type=checkbox]'));
      $('.sp-edit-pop input[type=checkbox]').checked = true;
      $('.sp-edit-pop .sp-edit-btn.primary').click();
      await wait(180);
    };
    await mark(3);
    ok('B2 手工标记加仓3 已触发：档数 -1，最大层号仍 25（底部不多档）',
      layers().length === n0 - 1 && Math.max(...layers()) === cap0
      && !domSides().some((s) => /加仓26/.test(s)),
      `${layers().length} 档 / 最大 ${Math.max(...layers())} / ${domSides().slice(-3).join('|')}`);
    await mark(5);
    ok('B3 再标记加仓5：档数 -2，槽位上限始终不涨',
      layers().length === n0 - 2 && Math.max(...layers()) === cap0,
      `${layers().length} 档 / 最大 ${Math.max(...layers())}`);
    const undo = $$('.sp-trade-undo').slice(-1)[0];
    if (undo) { undo.click(); await wait(180); }
    ok('B4 撤销手工成交后恢复一档，仍不补出新档', !!undo
      && layers().length === n0 - 1 && Math.max(...layers()) === cap0,
      `${layers().length} 档 / 最大 ${Math.max(...layers())}`);

    /* ----------------- C 本单成交里删除 / 恢复加仓挂单 ----------------- */
    const rows = () => $$('.sp-trade');
    const sides = () => rows().map((r) => (r.querySelector('.side') || {}).textContent || '');
    const adds = () => o.orders.filter((x) => x.kind === 'add');
    const n1 = adds().length;
    const p4 = adds().find((x) => x.layer === 4).price;
    const row4 = () => rows().find((r) => /加仓4/.test((r.querySelector('.side') || {}).textContent || ''));
    ok('C1 加仓挂单行有「改」「删」，止盈行没有「删」',
      !!row4() && row4().querySelectorAll('.sp-trade-acts button').length === 2
      && !rows().find((r) => /止盈/.test((r.querySelector('.side') || {}).textContent || ''))
        .querySelector('.sp-trade-del'),
      row4() ? row4().querySelector('.sp-trade-acts').textContent : 'no row');
    const acts = row4().querySelector('.sp-trade-acts').getBoundingClientRect();
    const qBox = row4().querySelector('.qty').getBoundingClientRect();
    ok('C2 「改/删」在第 1 行，没挤占第二行的量/额',
      acts.bottom <= qBox.top + 2 && qBox.width > 0,
      `acts.bottom=${acts.bottom.toFixed(1)} qty.top=${qBox.top.toFixed(1)}`);

    row4().querySelector('.sp-trade-del').click();
    await wait(180);
    ok('C3 点「删」：挂单少 1、该档不再挂出、其余档价格不变',
      adds().length === n1 - 1 && !adds().some((x) => x.layer === 4)
      && o.removedLayers.includes(4),
      adds().filter((x) => x.layer < 7).map((x) => `L${x.layer}@${x.price.toFixed(2)}`).join(' '));
    const i3 = sides().findIndex((s) => /加仓3/.test(s));
    const i4 = sides().findIndex((s) => /加仓4/.test(s));
    const i5 = sides().findIndex((s) => /加仓5/.test(s));
    ok('C4 原位留「× 加仓4 已删除」占位行，位置不变',
      /× 加仓4/.test(sides().join('|')) && !!rows().find((r) => r.classList.contains('deleted'))
      && i3 >= 0 && i4 === i3 + 1 && i5 === i4 + 1, sides().slice(0, 8).join('|'));

    rows().find((r) => r.classList.contains('deleted')).querySelector('.sp-trade-undo').click();
    await wait(180);
    ok('C5 点「恢复」：原层号 / 原阶梯价挂回，占位行消失',
      adds().length === n1 && !!adds().find((x) => x.layer === 4)
      && Math.abs(adds().find((x) => x.layer === 4).price - p4) < 1e-6
      && !rows().some((r) => r.classList.contains('deleted'))
      && !o.removedLayers.includes(4),
      adds().filter((x) => x.layer < 7).map((x) => `L${x.layer}@${x.price.toFixed(2)}`).join(' '));
    /* ------------- D 卖出已盈利的加仓单：回到未成交状态、本轮继续 ------------- */
    const hist0 = $$('.sp-hist').length;
    const anchor = o.position.layers[0].price;
    o.lastPrice = anchor * 1.08;              // 行情反弹，L3 这一档已盈利
    tl.strategy.apply();
    await wait(140);
    const buy3 = $$('.sp-trade.filled').find((r) => /✓ 加仓3/.test(
      (r.querySelector('.side') || {}).textContent || ''));
    const sell3 = buy3 && buy3.querySelector('.sp-trade-sell');
    ok('D1 盈利的加仓行出现「卖出」按钮', !!sell3,
      buy3 ? buy3.textContent.replace(/\s+/g, ' ').slice(0, 90) : 'no row');

    const held0 = o.position.layers.length;
    const cyc0 = o.position.cycle;
    const cycN0 = o.cycles;
    sell3.click();
    await wait(200);
    ok('D2 只平掉这一档，position / cycles 不变（本轮继续运行）',
      o.position && o.position.layers.length === held0 - 1
      && o.position.cycle === cyc0 && o.cycles === cycN0,
      `layers=${o.position && o.position.layers.length} cycle=${o.position && o.position.cycle}`);
    const pending3 = $$('.sp-trade.pending').find((r) => /○ 加仓3/.test(
      (r.querySelector('.side') || {}).textContent || ''));
    ok('D3 卖出后该档是「○ 加仓3」未成交挂单（带改/删），没有 ✓ 成交行与「撤销」',
      !!pending3 && !!pending3.querySelector('.sp-trade-del')
      && !$$('.sp-trade.filled').some((r) => /✓ 加仓3/.test((r.querySelector('.side') || {}).textContent || ''))
      && !$$('.sp-trade.filled').some((r) => /加仓3/.test(r.textContent) && r.querySelector('.sp-trade-undo')),
      $$('.sp-trade .side').map((s) => s.textContent).slice(0, 9).join('|'));
    ok('D4 历史成交多一轮，写明「加仓3 分批止盈 · 本轮继续」',
      $$('.sp-hist').length === hist0 + 1
      && $$('.sp-hist').some((r) => /分批止盈/.test(r.textContent) && /本轮继续/.test(r.textContent)),
      $$('.sp-hist').map((r) => r.textContent.replace(/\s+/g, ' ').slice(0, 60)).join(' | '));
    ok('D5 该档按原阶梯价重新挂出（可再次成交）',
      !!o.orders.find((x) => x.kind === 'add' && x.layer === 3)
      && Math.abs(o.orders.find((x) => x.kind === 'add' && x.layer === 3).price
        - anchor * (1 - o.params.dropPct / 100) ** 2) < 1e-6,
      `L3@${(o.orders.find((x) => x.kind === 'add' && x.layer === 3) || {}).price}`);
    /* ------- E 策略「自动成交」的加仓单：按实时价判定，盈利才出现卖出 ------- */
    const c = tl.charts[0].chart;
    // 冻结行情：真实推送会在断言之间塞进新 K 线 / 改 livePrice，
    // 把「只成交第 2 档」变成「第 3 档也成交」——行情大波动时这套断言必红。
    // E 段只吃脚本自己造的数据，跑完再还原。
    const realUpdateBar = c.updateBar.bind(c);
    const realPrepend = c.prepend.bind(c);
    c.updateBar = () => {};
    c.prepend = () => 0;
    tl.strategy.createOrder();
    const e = tl.strategy.getOrders().slice(-1)[0];
    const eAnchor = e.position.layers[0].price;
    const eLast = c.bars[c.bars.length - 1];
    const eDip = eAnchor * 0.96;
    // 追加一根下跌 K 线，让引擎自己成交第 2 档（不是手工「已触发」）
    c.bars.push({ t: eLast.t + 3600, o: eLast.c, h: eLast.c, l: eDip, c: eDip, v: 1 });
    tl.strategy.apply();
    await wait(160);
    const eAuto = e.fills.find((f) => f.type === 'buy' && f.layer === 2);
    ok('E1 第 2 档由策略自动成交（非 manualFill）',
      !!eAuto && eAuto.manualFill !== true && e.position.layers.length === 2,
      `fills=${e.fills.filter((f) => f.type === 'buy').length} lastPrice=${e.lastPrice.toFixed(2)}`);

    // 实时价压在低点：未盈利时按钮完全不出现（真实行情推送的 livePrice 会反弹，需显式设置）
    c.livePrice = eDip;
    tl.strategy.apply();
    await wait(140);
    const eRow = () => $$('.sp-trade.filled').find((r) => /✓ 加仓2/.test(
      (r.querySelector('.side') || {}).textContent || ''));
    ok('E2 未盈利时不出现「卖出」按钮', !!eRow() && !eRow().querySelector('.sp-trade-sell'),
      eRow() ? eRow().textContent.replace(/\s+/g, ' ').slice(0, 90) : 'no row');

    c.livePrice = eAnchor * 1.08;
    tl.strategy.apply();
    await wait(140);
    const eBtn = eRow() && eRow().querySelector('.sp-trade-sell');
    ok('E3 实时价反弹后，自动成交档出现可用「卖出」',
      !!eBtn && !eBtn.disabled && /落袋/.test(eBtn.title),
      eBtn ? eBtn.title.slice(0, 100) : 'no button');
    const eCyc = e.position.cycle;
    eBtn.click();
    await wait(200);
    ok('E4 自动成交档卖出成功：本轮继续、该档回到未成交挂单',
      e.fills.some((f) => f.partial && f.layer === 2)
      && e.position && e.position.cycle === eCyc && e.cycles === 0
      && $$('.sp-trade.pending').some((r) => /○ 加仓2/.test((r.querySelector('.side') || {}).textContent || '')),
      $$('.sp-trade .side').map((s) => s.textContent).slice(0, 8).join('|'));
    c.updateBar = realUpdateBar;
    c.prepend = realPrepend;
  } catch (e) {
    ok('执行过程无异常', false, 'EXCEPTION: ' + (e && e.message ? e.message : e));
  }
  const pass = R.filter((x) => x.pass).length;
  return { total: R.length, pass, fail: R.length - pass, failed: R.filter((x) => !x.pass) };
})();
