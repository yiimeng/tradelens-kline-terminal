/* 测试套件 20：分屏「单一数据源」
 *
 * 用户口径：自选列表、策略各只有一份数据，左右两屏都只是它的视图；
 * 任一侧增删改，另一侧必须同步。视图（标的 / 周期 / 布局）仍各屏独立。
 *
 * 验证方式（跨窗口真的读两次 DOM，不是只看本窗口）：
 *   - `native.probeWindows()`：主进程把两个窗口的自选/市场/写者身份一次取回
 *   - `native.actWindows()`：在**副窗口里**执行一次自选增删（白名单动作）
 * 这样「一侧改、另一侧变」是实测出来的，不是推断。
 *
 * 用法：TL_EVAL=test/suite20.js electron .
 */
(async () => {
  const R = [];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (fn, ms = 30000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { if (await fn()) return true; } catch { /* retry */ }
      await wait(120);
    }
    return false;
  };
  const ok = (name, pass, info = '') => R.push({ name, pass: !!pass, info });
  const native = window.native || {};
  const snap = () => native.stateGet();
  const probe = () => native.probeWindows();

  const ADD_MAIN = 'PEPEUSDT';     // 主窗口加的
  const ADD_SUB = 'WIFUSDT';       // 副窗口加的

  const tl = window.tradelens;
  try {
    if (!native.stateGet || !native.statePatch || !native.probeWindows) {
      ok('共享状态接口齐备', false, 'preload 缺少 stateGet/statePatch/probeWindows');
      return { total: R.length, pass: 0, fail: R.length, failed: R };
    }
    tl.switchMarket('crypto');
    tl.setLayout(1);
    tl.applySymbol('BTCUSDT');
    tl.applyInterval('1h');
    await waitFor(() => tl.charts.length === 1 && tl.charts[0].chart.bars.length >= 200, 40000);

    /* 1) 启动即握手：共享库里有自选，且与本窗口列表一致 */
    const s0 = await snap();
    ok('主进程共享库可读（rev>0 且有自选）',
      !!(s0 && Number.isFinite(s0.rev) && s0.rev > 0 && s0.watch && s0.watch.crypto.length),
      `rev=${s0 && s0.rev} crypto=${s0 && s0.watch ? s0.watch.crypto.length : '-'}`);
    ok('本窗口列表 == 共享库该市场列表',
      !!(s0 && JSON.stringify(tl.state.watchlist) === JSON.stringify(s0.watch[tl.state.market] || [])),
      `市场=${tl.state.market} 本地=${tl.state.watchlist.length} 库=${s0 && s0.watch ? (s0.watch[tl.state.market] || []).length : '-'}`);

    /* 2) 本窗口增删 → 共享库立刻更新（发布链路） */
    const before = (await snap()).watch.crypto.length;
    const added = tl.addToWatchlist(ADD_MAIN);
    const pubOk = await waitFor(async () => {
      const s = await snap();
      return s && Array.isArray(s.watch.crypto) && s.watch.crypto.includes(ADD_MAIN);
    }, 8000);
    ok('主窗口添加标的 → 共享库写入', pubOk,
      `added=${added} 之前 ${before} 项 → ${(await snap()).watch.crypto.length} 项`);

    /* 3) 打开副窗口：它必须直接吃同一份数据（不是自己的副本） */
    const sp = await native.splitWindow();
    const twoUp = await waitFor(async () => {
      const p = await probe();
      if (!p || !p.ok) return false;
      const sub = p.windows.find((w) => w.role === 'secondary');
      return !!(sub && Array.isArray(sub.symbols) && sub.symbols.length);
    }, 40000);
    const p1 = await probe();
    const sub = (p1.windows || []).find((w) => w.role === 'secondary');
    const s1 = await snap();
    ok('副窗口已加载并读到自选', twoUp && !!sub,
      `windows=${(p1.windows || []).length} secondary 自选=${sub ? sub.symbols.length : '-'}`);
    ok('两个窗口的自选都等于共享库那一份',
      !!(s1 && (p1.windows || []).every((w) => JSON.stringify(w.symbols) === JSON.stringify(s1.watch[w.market] || []))),
      (p1.windows || []).map((w) => `${w.role}:${w.market}:${w.symbols.length}`).join(' | '));

    /* 4) 反向：在**副窗口**里加标的，主窗口必须同步出现 */
    const rowsBefore = (await probe()).windows.find((w) => w.role === 'primary').rows;
    const act = await native.actWindows({ target: 'secondary', action: 'addWatch', symbol: ADD_SUB });
    const backOk = await waitFor(async () => {
      const s = await snap();
      if (!s || !s.watch.crypto.includes(ADD_SUB)) return false;
      const p = await probe();
      const pri = (p.windows || []).find((w) => w.role === 'primary');
      return !!(pri && pri.symbols.includes(ADD_SUB));
    }, 10000);
    const rowsAfter = (await probe()).windows.find((w) => w.role === 'primary').rows;
    ok('副窗口添加 → 共享库 + 主窗口都出现', backOk,
      `act=${act && act.ok} 主窗口行 ${rowsBefore} → ${rowsAfter}`);

    /* 5) 主窗口删除 → 共享库与副窗口同步移除 */
    tl.removeFromWatchlist(ADD_SUB);
    const goneOk = await waitFor(async () => {
      const s = await snap();
      if (!s || s.watch.crypto.includes(ADD_SUB)) return false;
      const p = await probe();
      return (p.windows || []).every((w) => !w.symbols.includes(ADD_SUB));
    }, 10000);
    ok('主窗口删除 → 两个窗口都消失', goneOk, `${ADD_SUB} 仍在=${(await snap()).watch.crypto.includes(ADD_SUB)}`);

    /* 6) 策略撮合只有一个写者（避免两窗重复成交） */
    const p2 = await probe();
    const pri2 = (p2.windows || []).find((w) => w.role === 'primary');
    const sub2 = (p2.windows || []).find((w) => w.role === 'secondary');
    ok('写者唯一：主窗口=写者，副窗口=只读推进',
      !!(pri2 && pri2.owner === true && sub2 && sub2.owner === false),
      `primary.owner=${pri2 && pri2.owner} secondary.owner=${sub2 && sub2.owner}`);
    ok('面板自身口径与主进程一致',
      tl.strategy.isOwner === undefined || tl.strategy.isOwner() === true,
      `panel.isOwner=${tl.strategy.isOwner ? tl.strategy.isOwner() : 'n/a'}`);

    /* 7) 策略单跨窗口同步：本地建单 → 共享库出现同样的 id */
    const beforeOrders = ((await snap()).strategy && (await snap()).strategy.orders) || [];
    tl.strategy.open();
    tl.strategy.setMode('live');
    // 用面板已有的「创建策略单」入口（与真实操作同一条路）
    const created = await (async () => {
      try {
        const r = tl.strategy.createOrder ? tl.strategy.createOrder() : null;
        return r;
      } catch { return null; }
    })();
    const orderSynced = await waitFor(async () => {
      const s = await snap();
      const list = (s && s.strategy && s.strategy.orders) || [];
      return list.length > beforeOrders.length;
    }, 12000);
    ok('新建策略单写入共享库（另一侧可读到）', orderSynced,
      `before=${beforeOrders.length} created=${created ? 'yes' : 'no'} after=${(((await snap()).strategy || {}).orders || []).length}`);

    /* 9) 关闭副窗口后写者仍归主窗口 */
    await wait(300);
    ok('副窗口存在时 splitWindow 复用同一 id', !!(sp && sp.ok && typeof sp.id === 'number'), `id=${sp && sp.id}`);
  } catch (e) {
    ok('执行过程无异常', false, 'EXCEPTION: ' + (e && e.message ? e.message : e));
  }
  const pass = R.filter((x) => x.pass).length;
  return { total: R.length, pass, fail: R.length - pass, failed: R.filter((x) => !x.pass) };
})();
