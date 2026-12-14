/* 测试套件 18：AI 策略接入 + 右侧可拉伸分隔条
 *
 * 覆盖（不联网：AI 规格直接通过 tl.ai.install 注入，跳过模型调用）：
 *   1. #vsplit 拖动改变策略列宽度、写入 localStorage、双击复位；
 *   2. AI 规格 → 注册 → 选中 → 图上出现入场/止损/止盈横线与标签（_aiLevelMarks）；
 *   3. 切回内置策略后 AI 点位被清空；
 *   4. 面板里的 AI 区块只在回测/创建出现，实盘隐藏。
 *
 * 用法：TL_EVAL=test/suite18.js electron .
 */
(async () => {
  const R = [];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (fn, ms = 40000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { if (fn()) return true; } catch { /* retry */ }
      await wait(120);
    }
    return false;
  };
  const ok = (name, pass, info = '') => R.push({ name, pass: !!pass, info });
  const tl = window.tradelens;

  try {
    tl.switchMarket('crypto');
    tl.setLayout(1);
    tl.applySymbol('BTCUSDT');
    tl.applyInterval('1h');
    await waitFor(() => tl.charts.length === 1 && tl.charts[0].chart.bars.length >= 200);
    const c = tl.charts[0].chart;

    tl.strategy.open();
    tl.strategy.setMode('backtest');
    await wait(260);

    /* ------------------------------------------------ 1. 分隔条 */
    const sp = document.getElementById('vsplit');
    const panel = document.getElementById('strategyPanel');
    ok('分隔条渲染出来了', !!sp && !!panel);
    const w0 = Math.round(panel.getBoundingClientRect().width);
    ok('策略面板默认宽度取自 CSS（280）', w0 >= 240 && w0 <= 340, `w=${w0}`);

    const rect = sp.getBoundingClientRect();
    const fire = (type, x) => sp.dispatchEvent(new PointerEvent(type, {
      clientX: x, clientY: rect.top + rect.height / 2,
      bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true,
    }));
    fire('pointerdown', rect.left + 3);
    fire('pointermove', rect.left - 57);   // 往左拖 60px → 面板变宽 60
    fire('pointerup', rect.left - 57);
    await wait(240);
    const w1 = Math.round(panel.getBoundingClientRect().width);
    ok('拖动分隔条后策略列变宽', w1 >= w0 + 40, `${w0} -> ${w1}`);
    let rail = {};
    try { rail = JSON.parse(localStorage.getItem('tl.rail') || '{}'); } catch { /* ignore */ }
    ok('宽度按面板分别记忆', Math.abs((rail.strategy || 0) - w1) <= 2, JSON.stringify(rail));

    sp.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await wait(260);
    const w2 = Math.round(panel.getBoundingClientRect().width);
    ok('双击复位到默认宽度', Math.abs(w2 - w0) <= 2, `${w2} vs ${w0}`);

    // 图表必须跟着变宽：没有重算画布的话 canvas 会留在旧尺寸
    ok('主图宽度随槽位联动', Math.abs(c.w - (c.host.getBoundingClientRect().width)) <= 2, `c.w=${c.w}`);

    /* ------------------------------------------------ 2. AI 策略 → 图上点位 */
    const px = c.bars[c.bars.length - 1].c;
    const spec = {
      engine: 'rules',
      name: '单测·始终持仓',
      type: 'other',
      side: 'long',
      timeframe: '1h',
      summary: '测试用：收盘价大于 0 即入场',
      reasoning: '只为验证链路',
      params: [
        { key: 'floor', label: '下限', value: Math.max(1, px * 0.01), min: 0, max: 1e9, step: 1, reason: '恒真阈值' },
      ],
      entry: { all: [{ left: { ind: 'close' }, op: '>', right: { ind: 'const', value: Math.max(0.0001, px * 0.01) } }] },
      exit: { stopLossPct: 3, takeProfitPct: 8 },
      sizing: { amount: 1000 },
    };
    const def = tl.ai.install(spec);
    await wait(120);   // 等面板收到 tl:ai-installed 重建下拉框
    ok('AI 规格注册成策略类型', !!def && /^ai:/.test(def.id) && def.ai === true, def && def.id);
    ok('策略下拉框里出现 AI 选项', (() => {
      const opt = [...document.querySelectorAll('.sp-select option')].find((o) => o.value === def.id);
      return !!opt && /^AI · /.test(opt.textContent);
    })());
    ok('useStrategy 能选中 AI 策略', tl.strategy.useStrategy(def.id) === true);
    await wait(320);

    const levels = Array.isArray(c.aiLevels) ? c.aiLevels : [];
    const kinds = [...new Set(levels.map((l) => l.kind))];
    ok('AI 关键点位写入图表', levels.length >= 3, `n=${levels.length} kinds=${kinds.join(',')}`);
    ok('含入场 / 止损 / 止盈三类', ['entry', 'stop', 'target'].every((k) => kinds.includes(k)), kinds.join(','));
    const entry = levels.find((l) => l.kind === 'entry');
    const stop = levels.find((l) => l.kind === 'stop');
    const target = levels.find((l) => l.kind === 'target');
    ok('止损在入场下方、止盈在上方',
      !!entry && !!stop && !!target && stop.price < entry.price && target.price > entry.price,
      `${stop && stop.price} / ${entry && entry.price} / ${target && target.price}`);

    c.render();
    await wait(120);
    const marks = Array.isArray(c._aiLevelMarks) ? c._aiLevelMarks : [];
    ok('点位真的画出来了（_aiLevelMarks 有记录）', marks.length >= 3, `marks=${marks.length}`);
    ok('没有任何买卖点三角（既有口径不破）',
      (c._strategyMarkDraws || []).length === 0);

    /* ------------------------------------------------ 3. 切回内置策略清空 */
    tl.strategy.useStrategy('martingale');
    await wait(300);
    ok('切回普通策略后 AI 点位被清空', (c.aiLevels || []).length === 0, `n=${(c.aiLevels || []).length}`);
    c.render();
    await wait(100);
    ok('画布上也不再有 AI 点位', (c._aiLevelMarks || []).length === 0);

    /* ------------------------------------------------ 4. 回测范围说明 */
    tl.strategy.setMode('backtest');
    await wait(220);
    const sInp = document.querySelector('.sp-start-input');
    sInp.value = '2000-01-01T00:00';
    sInp.dispatchEvent(new Event('input', { bubbles: true }));
    await wait(520);
    const hint1 = (document.querySelector('.sp-p-hint-txt') || {}).textContent || '';
    const alignBtn = document.querySelector('.sp-p-hint-act');
    ok('开始时间早于图表数据时给出说明', /早于图表数据/.test(hint1), hint1);
    ok('提供「对齐到最早一根」', !!alignBtn && getComputedStyle(alignBtn).display !== 'none');
    if (alignBtn) alignBtn.click();
    await wait(520);
    const hint2 = (document.querySelector('.sp-p-hint-txt') || {}).textContent || '';
    ok('对齐后不再告警且说明起点', !/早于图表数据/.test(hint2)
      && /从图表最早一根开始|首根参与/.test(hint2), hint2);
    const clearBtn = document.querySelector('.sp-start-clear');
    if (clearBtn) clearBtn.click();
    await wait(300);

        /* ------------------------------------------------ 4. AI 区块显隐 */
    const aiSect = document.querySelector('.sp-ai');
    ok('AI 区块存在（输入框 + 解析按钮）',
      !!aiSect && !!document.querySelector('.sp-ai-input') && !!document.querySelector('.sp-ai-run'));
    ok('回测模式下 AI 区块可见', aiSect && aiSect.style.display !== 'none');
    tl.strategy.setMode('live');
    await wait(200);
    ok('实盘模式下 AI 区块隐藏', aiSect && aiSect.style.display === 'none');
    tl.strategy.setMode('backtest');
    await wait(200);
  } catch (e) {
    R.push({ name: 'fatal', pass: false, info: String(e && e.stack ? e.stack : e).slice(0, 400) });
  }

  const pass = R.filter((x) => x.pass).length;
  const failed = R.filter((x) => !x.pass);
  return {
    total: R.length,
    pass,
    fail: failed.length,
    failed,
    log: R.map((x) => `${x.pass ? 'ok  ' : 'FAIL'} ${x.name}${x.info ? ` | ${x.info}` : ''}`),
  };
})();
