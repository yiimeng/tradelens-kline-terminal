/* suite15：环境指标（VIX / 恐惧贪婪 / ahr999）的取数与出图
 * 这三个都依赖外部源，之前 Yahoo 一 403 就整块空白（ahr999 就是这么消失的），
 * 所以专门补一套：取数非空 + 加到图上真能画出点。
 */
(async () => {
  const R = [];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (fn, ms = 30000) => {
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

  const tl = window.tradelens;
  const $ = (s) => document.querySelector(s);
  const chart = () => tl.charts[0] && tl.charts[0].chart;
  const comp = (type) => ((chart() && chart().compiled) || []).find((c) => c.type === type);
  const vals = (type) => {
    const c = comp(type);
    if (!c || !c.series || !c.series[0] || !Array.isArray(c.series[0].values)) return [];
    return c.series[0].values.filter((v) => Number.isFinite(v));
  };

  // 套件共用 profile，先把标的摆正
  try { tl.applySymbol('BTCUSDT'); } catch { /* 等下面轮询 */ }
  const ready = await waitFor(() => chart() && chart().symbol === 'BTCUSDT' && chart().bars.length > 50, 45000);
  if (!ready) {
    return { total: 1, pass: 0, fail: 1, failed: [{ name: '启动', info: '首屏 K 线未加载' }] };
  }

  await test('三个序列都能取到（VIX / 恐惧贪婪 / ahr999）', async () => {
    const mod = await import('./js/sentiment.js');
    const d = await mod.loadSeries({ force: true });
    const bad = [];
    if (d.vix.length < 100) bad.push(`VIX ${d.vix.length}`);
    if (d.ahr.length < 100) bad.push(`ahr999 ${d.ahr.length}`);
    // 恐惧贪婪只有 alternative.me 一个源，它在境外、国内没有替代，
    // 取不到是网络现实而不是代码问题 —— 只要 errors 里明确报了它就不算失败。
    // VIX（新浪 VX 期货）和 ahr999（LBank 日线）都有国内源，必须拿到。
    const fngFailed = d.errors.some((e) => String(e).startsWith('恐惧贪婪'));
    if (d.fng.length < 100 && !fngFailed) bad.push(`恐惧贪婪 ${d.fng.length}`);
    if (bad.length) return { pass: false, info: bad.join(' / ') + (d.errors.length ? ` | ${d.errors.join('; ')}` : '') };
    return {
      pass: true,
      info: `VIX ${d.vix.length} · FNG ${d.fng.length}${fngFailed ? '(源不可达，跳过)' : ''} · ahr ${d.ahr.length}`,
    };
  });

  await test('残缺缓存不会挡住重试（Yahoo 挂掉时缓存过空数组）', async () => {
    const mod = await import('./js/sentiment.js');
    // 塞一个「有 fng 但没有 ahr/vix」的缓存，模拟旧版本留下的坏包
    localStorage.setItem('tl.sentiment.series.v2', JSON.stringify({
      at: Date.now(),
      data: { vix: [], fng: [[1, 50]], ahr: [], updated: '' },
    }));
    mod._resetLiveSeries();
    const cached = mod.liveSeries();
    const d = await mod.loadSeries();
    return {
      pass: cached === null && d.ahr.length > 100 && d.vix.length > 100,
      info: `坏缓存→${cached === null ? '已忽略' : '命中'}，重拉 ahr ${d.ahr.length} / vix ${d.vix.length}`,
    };
  });

  await test('资金流页的「当前值」也拿得到 VIX（loadSentiment）', async () => {
    const mod = await import('./js/sentiment.js');
    const d = await mod.loadSentiment({ force: true });
    if (!d.vix) return { pass: false, info: d.errors.join('；') || 'vix 为空' };
    return {
      pass: d.vix.value > 5 && d.vix.value < 90,
      info: `VIX ${d.vix.value.toFixed(2)}（前值 ${d.vix.prev == null ? '—' : d.vix.prev.toFixed(2)}）`,
    };
  });

  await test('S&P 500 市场宽度能取到 11 个行业（东财源）', async () => {
    const mod = await import('./js/breadth.js');
    const d = await mod.loadBreadth({ force: true });
    return {
      pass: d.okCount >= 10 && d.dates.length > 1000 && d.total.length > 100,
      info: `${d.okCount}/11 个行业 · ${d.dates.length} 个交易日 · 最新 ${d.updated}`,
    };
  });

  const addInd = async (re) => {
    $('#btnIndicators').click();
    await wait(250);
    const it = [...document.querySelectorAll('#indicatorPopover .pop-item')].find((n) => re.test(n.textContent));
    if (it) it.click();
    await wait(300);
    return !!it;
  };

  await test('ahr999 加到图上能画出点，且落在 0.05~20 的合理区间', async () => {
    const found = await addInd(/ahr999/i);
    if (!found) return { pass: false, info: '面板里没有 ahr999' };
    // 取数是异步的，等它补进指标
    const ok = await waitFor(() => vals('AHR999').length > 10, 25000);
    if (!ok) return { pass: false, info: '加了但一直没数据（取数失败？）' };
    const v = vals('AHR999');
    const last = v[v.length - 1];
    return {
      pass: last > 0.05 && last < 20,
      info: `${v.length} 个点，最新 ${last.toFixed(3)}`,
    };
  });

  await test('ahr999 值域跟着曲线走（没到定投线就不把副图撑高）', () => {
    const c = comp('AHR999');
    if (!c) return { pass: true, info: 'SKIP 没加 ahr999' };
    const pane = chart().panes.find((p) => p.id === c.key);
    if (!pane) return { pass: false, info: '找不到副图' };
    const v = c.series[0].values.filter((x) => Number.isFinite(x));
    if (!v.length) return { pass: true, info: 'SKIP 无数据' };
    const vmin = Math.min(...v);
    const vmax = Math.max(...v);
    const span = Math.max(1e-6, vmax - vmin);
    // 值域上沿不应该被 1.2 那条定投线硬撑上去
    const follows = pane.scale.max <= vmax + span * 0.6 && pane.scale.min >= vmin - span * 0.6;
    const labels = pane.guideLabels || [];
    return {
      pass: follows && labels.length === 2,
      info: `数据 ${vmin.toFixed(2)}~${vmax.toFixed(2)} → 值域 ${pane.scale.min.toFixed(2)}~${pane.scale.max.toFixed(2)}`,
    };
  });

  await test('VIX 加到图上能画出点，且落在 5~90 的合理区间', async () => {
    const found = await addInd(/VIX/);
    if (!found) return { pass: false, info: '面板里没有 VIX' };
    const ok = await waitFor(() => vals('VIX').length > 10, 25000);
    if (!ok) return { pass: false, info: '加了但一直没数据' };
    const v = vals('VIX');
    const last = v[v.length - 1];
    return { pass: last > 5 && last < 90, info: `${v.length} 个点，最新 ${last.toFixed(2)}` };
  });

  // 收尾：别把这一堆指标留给后面的套件
  for (const t of ['AHR999', 'VIX']) {
    const c = comp(t);
    if (c) { try { chart().removeIndicator(c.key); } catch { /* 忽略 */ } }
  }

  const pass = R.filter((x) => x.pass).length;
  return { total: R.length, pass, fail: R.length - pass, failed: R.filter((x) => !x.pass) };
})();
