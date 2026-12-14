/* 图例折叠开关冒烟：
 *   1) 加主图指标后，标题行出现「指标 N」按钮
 *   2) 点一下收起 → 胶囊/数值不再画（命中区里只剩这个开关），指标本身仍在校算
 *   3) 再点一下展开 → 胶囊回来
 *   4) 状态写进 localStorage，重启保持
 *
 * 图例是 canvas 画的，只能靠 chart._legendHits 判断「画了什么、能点什么」。
 */
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 20 && !window.tradelens; i += 1) await wait(200);
  const tl = window.tradelens;
  const chart = tl.charts[0].chart;

  for (let i = 0; i < 40; i += 1) { await wait(400); if (chart.bars.length > 0) break; }

  // 先把状态重置成「展开」，避免上一次运行留下的偏好干扰
  chart.legendCollapsed = false;
  chart.addIndicator('MA');
  chart.addIndicator('BOLL');
  chart.addIndicator('RSI');   // 副图，用来确认折叠不影响副图
  await wait(400);

  const acts = () => (chart._legendHits || []).map((h) => h.action);
  const out = { steps: [] };

  const snap = (tag) => ({
    tag,
    collapsed: chart.legendCollapsed,
    acts: acts(),
    compiled: chart.compiled.length,
    // 图例里指标胶囊的名字按钮（toggle/remove）还有没有
    chips: (chart._legendHits || []).filter((h) => h.action === 'remove').length,
    subPanes: (chart.panes || []).filter((p) => p.kind === 'sub').length,
    stored: (() => { try { return localStorage.getItem('tl.legend.collapsed'); } catch { return null; } })(),
  });

  out.steps.push(snap('加完指标'));

  // 点按钮：走真实 pointerdown，确保命中区坐标和绘制一致
  const clickToggle = async () => {
    const hit = (chart._legendHits || []).find((h) => h.action === 'collapse');
    if (!hit) return false;
    const r = chart.host.getBoundingClientRect();
    chart.host.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true,
      clientX: r.left + hit.x + hit.w / 2,
      clientY: r.top + hit.y + hit.h / 2,
      pointerId: 1,
    }));
    await wait(250);
    return true;
  };

  out.clicked1 = await clickToggle();
  out.steps.push(snap('收起后'));

  out.clicked2 = await clickToggle();
  out.steps.push(snap('再展开'));

  return out;
})();
