/* 测试套件 19：Pine 编辑器端到端
 *
 * 覆盖用户口径「TradingView 的脚本拿过来就能直接用」的核心链路：
 *   - 抽屉能开、能关，展开时把 .grid 底边让出来（舞台不被遮挡）
 *   - 粘贴一段社区风格脚本 → 运行 → 成为图上的指标实例（PINE:<id>）
 *   - plot / hline / bgcolor / plotshape 各自落到 chart 的 line/levels/vbands/points
 *   - input.* 元数据回流成参数定义（参数面板据此生成控件）
 *   - 语法错误在控制台显形，不会静默把图画空
 *
 * 用法：TL_EVAL=test/suite19.js electron .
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

  const SRC = `//@version=5
indicator("E2E Pine", overlay=true)
len = input.int(20, "长度", minval=2)
e = ta.ema(close, len)
s = ta.sma(close, len * 2)
plot(e, "EMA", color=color.blue, linewidth=2)
plot(s, "SMA", color=color.orange)
hline(40000, "轴", color=color.gray)
bgcolor(e > s ? color.new(color.green, 88) : na)
plotshape(ta.crossover(e, s), "金叉", shape.triangleup, location.belowbar, color.green)
`;
  const BAD = `//@version=5
indicator("Bad Pine")
plot(nosuchfunc(close))
`;

  const tl = window.tradelens;
  try {
    tl.switchMarket('crypto');
    tl.setLayout(1);
    tl.applySymbol('BTCUSDT');
    tl.applyInterval('1h');
    await waitFor(() => tl.charts.length === 1 && tl.charts[0].chart.bars.length >= 200, 40000);
    const chart = tl.charts[0].chart;

    /* 清场：前面套件可能留下指标（slot 会恢复），副图数量会变成 2 以上，
     * 这里按「本套件自己创建的指标」来断言，先全部摘掉。 */
    for (const inst of [...(chart.indicators || [])]) chart.removeIndicator(inst.key);
    await wait(200);

    // 1) 抽屉开合 + 舞台让位
    tl.pine.loadTemplate(SRC, 'E2E Pine');
    ok('抽屉已展开', await waitFor(() => $('#pineDrawer') && $('#pineDrawer').classList.contains('show'), 5000),
      `class=${$('#pineDrawer') && $('#pineDrawer').className}`);
    await wait(60);
    const stage = document.querySelector('.stage');
    const insetBottom = getComputedStyle($('#grid')).bottom;
    ok('展开时 .stage 标记 pine-open 且 grid 让出底部',
      stage.classList.contains('pine-open') && insetBottom !== '0px',
      `insetBottom=${insetBottom}`);
    ok('编辑器里是刚导入的脚本', ($('#pnCode').value || '').includes('E2E Pine'),
      ($('#pnCode').value || '').slice(0, 40));

    // 2) 运行 → 成为指标实例
    $('#pnRun').click();
    const added = await waitFor(() => (chart.indicators || []).some((i) => String(i.type).startsWith('PINE:')), 15000);
    ok('脚本已成为图表指标实例', added,
      (chart.indicators || []).map((i) => i.type).join(','));

    // 3) 编译结果落到对应序列
    const drawn = await waitFor(() => {
      const c = (chart.compiled || []).find((x) => String(x.type).startsWith('PINE:'));
      return c && (c.series || []).some((s) => Array.isArray(s.values) && s.values.some((v) => v !== null));
    }, 30000);
    const compiled = (chart.compiled || []).find((x) => String(x.type).startsWith('PINE:'));
    const kinds = compiled ? [...new Set(compiled.series.map((s) => s.type))] : [];
    const lineSeries = compiled ? compiled.series.filter((s) => s.type === 'line') : [];
    const lastVal = (() => {
      for (const s of lineSeries) {
        for (let i = s.values.length - 1; i >= 0; i -= 1) if (s.values[i] !== null) return s.values[i];
      }
      return null;
    })();
    ok('plot 出线且有数值', drawn && Number.isFinite(lastVal), `kinds=${kinds.join(',')} last=${lastVal}`);

    const hasLevels = compiled && compiled.series.some((s) => s.type === 'levels'
      && (s.items || []).some((it) => it.p === 40000));
    ok('hline → levels（40000 那条）', hasLevels, `levels=${compiled ? compiled.series.filter((s) => s.type === 'levels').length : 0}`);

    const hasBands = compiled && compiled.series.some((s) => s.type === 'vbands' && (s.bands || []).length > 0);
    ok('bgcolor → vbands 底色', hasBands, `vbands=${compiled ? compiled.series.filter((s) => s.type === 'vbands').length : 0}`);

    const hasPoints = compiled && compiled.series.some((s) => s.type === 'points' && (s.points || []).length > 0);
    ok('plotshape → points 标记', hasPoints, `points=${compiled ? compiled.series.filter((s) => s.type === 'points').length : 0}`);

    // 4) 参数元数据回流（参数面板需要）
    const type = (chart.indicators.find((i) => String(i.type).startsWith('PINE:')) || {}).type;
    const def = type && tl.indicators ? tl.indicators[type] : null;
    ok('input.int 生成参数定义', !!(def && (def.params || []).some((p) => p.key === '长度')),
      def ? JSON.stringify((def.params || []).map((p) => p.key)) : 'no def');

    // 5) 语法错误要在控制台显形
    $('#pnCode').value = BAD;
    $('#pnCode').dispatchEvent(new Event('input'));
    $('#pnRun').click();
    const errShown = await waitFor(() => {
      const logs = [...document.querySelectorAll('#pnConsole .pn-log')];
      return logs.some((l) => l.classList.contains('error'));
    }, 20000);
    ok('错误脚本在控制台报错', errShown,
      [...document.querySelectorAll('#pnConsole .pn-log')].slice(-2).map((l) => l.textContent).join(' | ').slice(0, 160));

    // 6) 副图脚本：振荡器不带 overlay=true，要落在副图且底色（bgcolor）也画
    const SUB = `//@version=5
indicator("RSI 副图", overlay=false)
r = ta.rsi(close, 14)
plot(r, "RSI", color=color.purple)
hline(70, "超买", color=color.red, linestyle=hline.style_dashed)
bgcolor(r > 70 ? color.new(color.red, 85) : na)
`;
    tl.pine.loadTemplate(SUB, 'RSI 副图');
    await wait(300);
    $('#pnRun').click();
    const subOk = await waitFor(() => {
      const c = (chart.compiled || []).find((x) => String(x.type).startsWith('PINE:') && x.pane === 'sub');
      return c && (c.series || []).some((s) => s.values && s.values.some((v) => v !== null));
    }, 30000);
    const subCompiled = (chart.compiled || []).find((x) => x.pane === 'sub' && String(x.type).startsWith('PINE:'));
    const paneKinds = (chart.panes || []).map((p) => `${p.kind}:${(p.series || []).length}`).join(',');
    ok('无 overlay=true 的脚本落到副图', subOk && !!subCompiled && chart.panes.length === 2,
      `pane=${subCompiled && subCompiled.pane} panes=${chart.panes.length} kinds=${paneKinds} 指标=${chart.indicators.map((i) => i.type).join(',')}`);
    ok('副图里 bgcolor 也产出 vbands',
      !!subCompiled && subCompiled.series.some((s) => s.type === 'vbands' && (s.bands || []).length > 0),
      `kinds=${subCompiled ? [...new Set(subCompiled.series.map((s) => s.type))].join(',') : '-'}`);

    // 7) 关闭后舞台恢复
    $('#pnClose').click();
    await wait(80);
    ok('关闭后撤销 pine-open 与底部让位',
      !stage.classList.contains('pine-open') && getComputedStyle($('#grid')).bottom === '0px',
      `bottom=${getComputedStyle($('#grid')).bottom}`);
  } catch (e) {
    ok('执行过程无异常', false, 'EXCEPTION: ' + (e && e.message ? e.message : e));
  }
  const pass = R.filter((x) => x.pass).length;
  return { total: R.length, pass, fail: R.length - pass, failed: R.filter((x) => !x.pass) };
})();
