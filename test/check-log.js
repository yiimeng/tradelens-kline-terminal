/* 对数坐标开关冒烟：
 *   1) 右下角（时间轴右侧、价格轴下方）有 A|L 里的 L（命中区 action='log'）
 *   2) 点一下 → mainScale.log 变 true，且 v2y 变成「每个数量级等距」
 *   3) 再点一下 → 回到线性
 *   4) 状态写进 localStorage，重建图表后保持
 */
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 20 && !window.tradelens; i += 1) await wait(200);
  const tl = window.tradelens;
  const chart = tl.charts[0].chart;
  for (let i = 0; i < 40; i += 1) { await wait(300); if (chart.bars.length) break; }

  chart.setLogScale(false);
  await wait(400);

  const hit = () => (chart._legendHits || []).find((h) => h.action === 'log');
  const geo = () => {
    const s = chart.mainScale;
    // 用当前值域里的两个「10 倍」价位量像素距离，log 下应相等
    const a = s.min * 2;
    const b = s.min * 4;
    const c = s.min * 8;
    return {
      min: +s.min.toFixed(2),
      max: +s.max.toFixed(2),
      d1: +(s.v2y(a) - s.v2y(b)).toFixed(2),
      d2: +(s.v2y(b) - s.v2y(c)).toFixed(2),
    };
  };
  const click = async () => {
    const h = hit();
    if (!h) return false;
    const r = chart.host.getBoundingClientRect();
    chart.host.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true,
      clientX: r.left + h.x + h.w / 2,
      clientY: r.top + h.y + h.h / 2,
      pointerId: 1,
    }));
    await wait(350);
    return true;
  };

  const before = { hit: !!hit(), box: hit(), log: chart.mainScale.log, geo: geo() };
  const clicked = await click();
  const after = {
    log: chart.mainScale.log,
    geo: geo(),
    stored: (() => { try { return localStorage.getItem('tl.chart.log'); } catch { return null; } })(),
    hit: !!hit(),
  };
  await click();
  const back = { log: chart.mainScale.log, geo: geo() };

  // 按钮应该落在轴交叉的角落（x 在绘图区右侧的价格轴上、y 在时间轴内）
  const box = before.box;
  const pane = chart.panes[0];
  const nearRight = box ? box.x > chart.plotW - 60 : false;
  const nearBottom = box ? box.y > pane.top + pane.height - 60 : false;

  return { before, clicked, after, back, nearRight, nearBottom, plotW: chart.plotW, paneH: pane.height };
})();
